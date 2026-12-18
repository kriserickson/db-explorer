using System.Collections.Concurrent;
using System.Data;
using System.Data.Common;
using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using Microsoft.Data.Sqlite;
using Serilog;

namespace DbExplorer.Engine.Services;

public sealed partial class QueryExecutionService
{
    private readonly ProjectService _projects;
    private readonly AppDatabase _appDb;
    private readonly ProviderRegistry _providers;
    private readonly SshTunnelManager _tunnels;
    private readonly GridEditEngine _gridEdit;
    private readonly DatabaseSessionManager _sessions;
    private readonly AzureFirewallService? _azureFirewall;
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _activeQueries = new();

    public QueryExecutionService(
        ProjectService projects,
        AppDatabase appDb,
        ProviderRegistry providers,
        SshTunnelManager tunnels,
        GridEditEngine gridEdit,
        DatabaseSessionManager? sessions = null,
        AzureFirewallService? azureFirewall = null)
    {
        _projects = projects;
        _appDb = appDb;
        _providers = providers;
        _tunnels = tunnels;
        _gridEdit = gridEdit;
        _sessions = sessions ?? new DatabaseSessionManager();
        _azureFirewall = azureFirewall;
    }

    public SessionStatus? GetSessionStatus(string sessionId) => _sessions.TryGetStatus(sessionId);

    public Task<bool> CloseSessionAsync(string sessionId) => _sessions.CloseSessionAsync(sessionId);

    public async Task<SessionTransactionResponse> ExecuteSessionTransactionAsync(
        string sessionId,
        SessionTransactionRequest req,
        CancellationToken ct)
    {
        var project = _projects.GetProject(req.ProjectId);
        var config = project.Connections.FirstOrDefault(c => c.Id == req.ConnectionId)
            ?? throw new KeyNotFoundException($"Connection '{req.ConnectionId}' not found.");

        ConnectionSafeguards.RequireWritable(config);
        var session = await GetOrOpenSessionAsync(sessionId, project, config, req.Database, ct);
        if (!await session.TryEnterAsync(ct))
        {
            throw new OperationCanceledException("Database session was closed while acquiring transaction lock.");
        }

        var shouldInvalidate = false;
        try
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, session.ClosingToken);
            var status = await _sessions.ExecuteTransactionActionAsync(session, req.Action, req.AutoCommit, linked.Token);
            return new SessionTransactionResponse(status);
        }
        catch (Exception ex)
        {
            EngineDiagnostics.Failure("Session transaction", ex, config.Kind);
            shouldInvalidate = session.Connection.State != System.Data.ConnectionState.Open;
            var fallbackStatus = session.IsClosing
                ? session.ToStatus()
                : await _sessions.InspectStateAsync(session, CancellationToken.None);
            return new SessionTransactionResponse(fallbackStatus, ex.Message);
        }
        finally
        {
            session.Exit();
            if (shouldInvalidate)
            {
                await _sessions.InvalidateBrokenSessionAsync(session);
            }
        }
    }

    public bool SupportsDatabaseEnforcedReadOnly(DatabaseKind kind)
        => _providers.Resolve(kind).SupportsDatabaseEnforcedReadOnly;

    public async Task<(DbConnection Connection, IDatabaseProvider Provider, TunnelLease? Tunnel)> OpenReadOnlyConnectionAsync(
        ProjectManifest project,
        ConnectionConfig config,
        CancellationToken ct,
        string? databaseOverride = null)
    {
        var provider = _providers.Resolve(config.Kind);
        if (!provider.SupportsDatabaseEnforcedReadOnly)
        {
            throw new NotSupportedException(
                $"Database-enforced read-only sampling is not supported for {config.Kind} connections.");
        }

        var password = _appDb.GetDatabasePassword(config);
        TunnelLease? lease = null;
        string? hostOverride = null;
        int? portOverride = null;

        if (!string.IsNullOrWhiteSpace(config.SshProfileId) && config.Kind != DatabaseKind.Sqlite)
        {
            var sshProfile = project.SshProfiles.FirstOrDefault(s => s.Id == config.SshProfileId)
                ?? throw new KeyNotFoundException($"SSH profile '{config.SshProfileId}' not found.");
            var remoteHost = config.Host ?? "127.0.0.1";
            var remotePort = config.Port ?? provider.DefaultPort;
            lease = await _tunnels.AcquireAsync(sshProfile, remoteHost, remotePort, ct);
            hostOverride = lease.LocalHost;
            portOverride = lease.LocalPort;
        }

        DbConnection? conn = null;
        try
        {
            conn = provider.CreateReadOnlyConnection(config, password, hostOverride, portOverride, databaseOverride);
            await conn.OpenAsync(ct);
            return (conn, provider, lease);
        }
        catch
        {
            if (conn is not null) await conn.DisposeAsync();
            lease?.Dispose();
            throw;
        }
    }

    public async Task<(DbConnection Connection, IDatabaseProvider Provider, TunnelLease? Tunnel)> OpenConnectionAsync(
        ProjectManifest project,
        ConnectionConfig config,
        CancellationToken ct,
        string? databaseOverride = null)
    {
        var password = _appDb.GetDatabasePassword(config);
        return await OpenConnectionWithPasswordAsync(project, config, password, ct, databaseOverride);
    }

    private async Task<(DbConnection Connection, IDatabaseProvider Provider, TunnelLease? Tunnel)> OpenConnectionWithPasswordAsync(
        ProjectManifest project,
        ConnectionConfig config,
        string? password,
        CancellationToken ct,
        string? databaseOverride = null,
        bool checkFirewall = true)
    {
        var (conn, provider, lease) = await PrepareConnectionWithPasswordAsync(project, config, password, ct, databaseOverride);
        try
        {
            if (checkFirewall) await OpenPreparedConnectionAsync(conn, config, ct);
            else await conn.OpenAsync(ct);
            return (conn, provider, lease);
        }
        catch
        {
            await conn.DisposeAsync();
            lease?.Dispose();
            throw;
        }
    }

    internal async Task OpenPreparedConnectionAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct)
    {
        try { await connection.OpenAsync(ct); }
        catch (Microsoft.Data.SqlClient.SqlException ex)
        {
            var offer = _azureFirewall is null ? null : await _azureFirewall.FindOfferAsync(config, ex, ct);
            if (offer is not null) throw new AzureFirewallException(ex, offer);
            throw;
        }
    }

    private async Task<DatabaseSession> GetOrOpenSessionAsync(
        string sessionId, ProjectManifest project, ConnectionConfig config, string? database, CancellationToken ct)
    {
        try
        {
            return await _sessions.GetOrOpenAsync(sessionId, project, config, database,
                (p, c, token, db) => OpenConnectionWithPasswordAsync(p, c, _appDb.GetDatabasePassword(c), token, db, checkFirewall: false), ct);
        }
        catch (Microsoft.Data.SqlClient.SqlException ex)
        {
            // Do the CLI and ARM lookup after the session manager releases its registry lock.
            var offer = _azureFirewall is null ? null : await _azureFirewall.FindOfferAsync(config, ex, ct);
            if (offer is not null) throw new AzureFirewallException(ex, offer);
            throw;
        }
    }

    public Task<(DbConnection Connection, IDatabaseProvider Provider, TunnelLease? Tunnel)> PrepareConnectionAsync(
        ProjectManifest project, ConnectionConfig config, CancellationToken ct, string? databaseOverride = null)
        => PrepareConnectionWithPasswordAsync(project, config, _appDb.GetDatabasePassword(config), ct, databaseOverride);

    private async Task<(DbConnection Connection, IDatabaseProvider Provider, TunnelLease? Tunnel)> PrepareConnectionWithPasswordAsync(
        ProjectManifest project, ConnectionConfig config, string? password, CancellationToken ct, string? databaseOverride)
    {
        var provider = _providers.Resolve(config.Kind);
        TunnelLease? lease = null;
        string? hostOverride = null;
        int? portOverride = null;

        if (!string.IsNullOrWhiteSpace(config.SshProfileId) && config.Kind != DatabaseKind.Sqlite)
        {
            var sshProfile = project.SshProfiles.FirstOrDefault(s => s.Id == config.SshProfileId)
                ?? throw new KeyNotFoundException($"SSH profile '{config.SshProfileId}' not found.");
            var remoteHost = config.Host ?? "127.0.0.1";
            var remotePort = config.Port ?? provider.DefaultPort;
            lease = await _tunnels.AcquireAsync(sshProfile, remoteHost, remotePort, ct);
            hostOverride = lease.LocalHost;
            portOverride = lease.LocalPort;
        }

        try
        {
            var conn = config.ReadOnly && config.Kind == DatabaseKind.Sqlite
                ? provider.CreateReadOnlyConnection(config, password, hostOverride, portOverride, databaseOverride)
                : provider.CreateConnection(config, password, hostOverride, portOverride, databaseOverride);
            return (conn, provider, lease);
        }
        catch
        {
            lease?.Dispose();
            throw;
        }
    }

    public async Task<DatabaseListResponse> ListDatabasesAsync(string projectId, string connectionId, CancellationToken ct)
    {
        var project = _projects.GetProject(projectId);
        var config = project.Connections.FirstOrDefault(c => c.Id == connectionId)
            ?? throw new KeyNotFoundException($"Connection '{connectionId}' not found.");

        var (conn, provider, tunnel) = await OpenConnectionAsync(project, config, ct);
        using (tunnel)
        await using (conn)
        {
            var dbs = await provider.ListDatabasesAsync(conn, config, ct);
            return new DatabaseListResponse(connectionId, config.Kind, dbs);
        }
    }

    public async Task<DatabaseListResponse> ListAdHocDatabasesAsync(string projectId, UpsertConnectionRequest req, CancellationToken ct)
    {
        var project = _projects.GetProject(projectId);
        var config = req.Connection;

        var password = ResolvePassword(project, config, req.Password, req.ClearPassword);

        var (conn, provider, tunnel) = await OpenConnectionWithPasswordAsync(project, config, password, ct);
        using (tunnel)
        await using (conn)
        {
            var dbs = await provider.ListDatabasesAsync(conn, config, ct);
            return new DatabaseListResponse(config.Id, config.Kind, dbs);
        }
    }

    public async Task<SshTestResponse> TestSshProfileAsync(string projectId, string sshProfileId, CancellationToken ct)
    {
        var project = _projects.GetProject(projectId);
        var profile = project.SshProfiles.FirstOrDefault(s => s.Id == sshProfileId)
            ?? throw new KeyNotFoundException($"SSH profile '{sshProfileId}' not found.");
        return await _tunnels.TestProfileAsync(profile, ct);
    }

    public async Task<ConnectionTestResponse> TestConnectionAsync(string projectId, string connectionId, CancellationToken ct)
    {
        var project = _projects.GetProject(projectId);
        var config = project.Connections.FirstOrDefault(c => c.Id == connectionId)
            ?? throw new KeyNotFoundException($"Connection '{connectionId}' not found.");

        return await TestConnectionCoreAsync(project, config, null, false, ct);
    }

    public async Task<ConnectionTestResponse> TestAdHocConnectionAsync(string projectId, UpsertConnectionRequest req, CancellationToken ct)
    {
        var project = _projects.GetProject(projectId);
        var config = req.Connection;

        return await TestConnectionCoreAsync(project, config, req.Password, req.ClearPassword, ct);
    }

    private string? ResolvePassword(ProjectManifest project, ConnectionConfig config, string? suppliedPassword, bool clearPassword = false)
    {
        if (clearPassword) return null;
        if (!string.IsNullOrEmpty(suppliedPassword)) return suppliedPassword;
        var saved = !string.IsNullOrWhiteSpace(config.Id)
            ? project.Connections.FirstOrDefault(c => c.Id == config.Id)
            : null;
        return _appDb.GetDatabasePassword(config with { SecretRef = saved?.SecretRef ?? config.SecretRef });
    }

    private async Task<ConnectionTestResponse> TestConnectionCoreAsync(
        ProjectManifest project,
        ConnectionConfig config,
        string? password,
        bool clearPassword,
        CancellationToken ct)
    {
        var sw = Stopwatch.StartNew();
        try
        {
            if (config.Kind == DatabaseKind.Sqlite)
            {
                var path = (config.FilePath ?? config.Database)?.Trim();
                if (string.IsNullOrWhiteSpace(path))
                {
                    sw.Stop();
                    return new ConnectionTestResponse(false, "SQLite file path is required.", sw.ElapsedMilliseconds);
                }

                var isMemory = path.Equals(":memory:", StringComparison.OrdinalIgnoreCase);
                if (!isMemory && !File.Exists(path))
                {
                    sw.Stop();
                    return new ConnectionTestResponse(false, $"SQLite database file not found: '{path}'.", sw.ElapsedMilliseconds);
                }

                // Never use ReadWriteCreate during Test so typos/missing paths never leave empty files on disk
                var builder = new SqliteConnectionStringBuilder
                {
                    DataSource = path,
                    Mode = isMemory ? SqliteOpenMode.Memory : config.ReadOnly ? SqliteOpenMode.ReadOnly : SqliteOpenMode.ReadWrite
                };
                await using var sqliteConn = new SqliteConnection(builder.ToString());
                await sqliteConn.OpenAsync(ct);
                sw.Stop();
                return new ConnectionTestResponse(true, "Connected successfully.", sw.ElapsedMilliseconds, sqliteConn.ServerVersion);
            }

            var resolvedPassword = ResolvePassword(project, config, password, clearPassword);
            var (conn, _, tunnel) = await OpenConnectionWithPasswordAsync(project, config, resolvedPassword, ct);
            using (tunnel)
            await using (conn)
            {
                sw.Stop();
                return new ConnectionTestResponse(true, "Connected successfully.", sw.ElapsedMilliseconds, conn.ServerVersion);
            }
        }
        catch (Exception ex)
        {
            sw.Stop();
            EngineDiagnostics.Failure("Test connection", ex, config.Kind);
            return new ConnectionTestResponse(false, ex.Message, sw.ElapsedMilliseconds, AzureFirewall: (ex as AzureFirewallException)?.Offer);
        }
    }

    public static string? ResolveEffectiveDatabase(ConnectionConfig config, string? databaseOverride)
    {
        if (!string.IsNullOrWhiteSpace(databaseOverride))
        {
            return config.Kind is DatabaseKind.Sqlite or DatabaseKind.Firebird
                ? Path.GetFileName(databaseOverride)
                : databaseOverride.Trim();
        }

        return config.Kind switch
        {
            DatabaseKind.SqlServer => string.IsNullOrWhiteSpace(config.Database) ? "master" : config.Database.Trim(),
            DatabaseKind.Postgres => string.IsNullOrWhiteSpace(config.Database) ? "postgres" : config.Database.Trim(),
            DatabaseKind.MySql => string.IsNullOrWhiteSpace(config.Database) ? null : config.Database.Trim(),
            DatabaseKind.Sqlite => Path.GetFileName(config.FilePath ?? config.Database ?? "sqlite"),
            DatabaseKind.Firebird => Path.GetFileName(config.FilePath ?? config.Database ?? "firebird"),
            _ => config.Database
        };
    }

    public void InvalidateSchema(ConnectionConfig config, string? database)
        => _appDb.RemoveCachedSchema(config.Id, ResolveEffectiveDatabase(config, database));

    public async Task<DatabaseSchemaResponse> GetSchemaAsync(string projectId, string connectionId, bool forceRefresh, CancellationToken ct, string? databaseOverride = null)
    {
        var project = _projects.GetProject(projectId);
        var config = project.Connections.FirstOrDefault(c => c.Id == connectionId)
            ?? throw new KeyNotFoundException($"Connection '{connectionId}' not found.");

        var effectiveDb = ResolveEffectiveDatabase(config, databaseOverride);

        if (!forceRefresh)
        {
            var cached = _appDb.GetCachedSchema(connectionId, effectiveDb);
            if (cached is not null) return cached;
        }

        var (conn, provider, tunnel) = await OpenConnectionAsync(project, config, ct, databaseOverride);
        using (tunnel)
        await using (conn)
        {
            var schema = await provider.IntrospectSchemaAsync(conn, config, ct);
            _appDb.SaveSchemaCache(schema, effectiveDb ?? schema.DatabaseName);
            return schema;
        }
    }

    public async Task<ExecuteQueryResponse> ExecuteAsync(ExecuteQueryRequest req, CancellationToken httpCt)
    {
        var project = _projects.GetProject(req.ProjectId);
        var config = project.Connections.FirstOrDefault(c => c.Id == req.ConnectionId)
            ?? throw new KeyNotFoundException($"Connection '{req.ConnectionId}' not found.");

        var historyFileId = !string.IsNullOrWhiteSpace(req.HistoryFileId) ? req.HistoryFileId : req.FileId;
        if (!string.IsNullOrWhiteSpace(historyFileId))
        {
            _appDb.RecordFileSnapshot(req.ProjectId, historyFileId, req.Sql, "execute");
        }

        var effectiveDb = ResolveEffectiveDatabase(config, req.Database);
        var queryId = string.IsNullOrWhiteSpace(req.QueryId) ? $"q_{Guid.NewGuid():N}" : req.QueryId;
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(httpCt);
        _activeQueries[queryId] = linkedCts;
        var sw = Stopwatch.StartNew();

        DatabaseSession? persistentSession = null;
        var sessionLockHeld = false;
        CancellationTokenSource? sessionLinkedCts = null;
        DbConnection? ephemeralConn = null;
        TunnelLease? ephemeralTunnel = null;
        DbTransaction? readOnlyTransaction = null;
        var phase = "open connection";

        try
        {
            var cachedSchema = _appDb.GetCachedSchema(config.Id, effectiveDb);
            DbConnection conn;
            IDatabaseProvider provider;
            CancellationToken execCt;

            if (config.ReadOnly)
            {
                ConnectionSafeguards.ValidateReadOnlySql(req.Sql, config.Kind);
                if (!string.IsNullOrWhiteSpace(req.SessionId)) await _sessions.CloseSessionAsync(req.SessionId);
                var enforced = SupportsDatabaseEnforcedReadOnly(config.Kind);
                var opened = enforced
                    ? await OpenReadOnlyConnectionAsync(project, config, linkedCts.Token, req.Database)
                    : await OpenConnectionAsync(project, config, linkedCts.Token, req.Database);
                conn = ephemeralConn = opened.Connection;
                ephemeralTunnel = opened.Tunnel;
                provider = opened.Provider;
                execCt = linkedCts.Token;
            }
            else if (!string.IsNullOrWhiteSpace(req.SessionId))
            {
                persistentSession = await GetOrOpenSessionAsync(
                    req.SessionId, project, config, req.Database, linkedCts.Token);
                if (!await persistentSession.TryEnterAsync(linkedCts.Token))
                {
                    throw new OperationCanceledException("Database session was closed before query execution began.");
                }
                sessionLockHeld = true;
                persistentSession.CurrentQuery = new(DateTimeOffset.UtcNow, DatabaseInsightsService.ShortSql(req.Sql)!);
                sessionLinkedCts = CancellationTokenSource.CreateLinkedTokenSource(linkedCts.Token, persistentSession.ClosingToken);
                execCt = sessionLinkedCts.Token;
                conn = persistentSession.Connection;
                provider = persistentSession.Provider;
            }
            else
            {
                var opened = await OpenConnectionAsync(project, config, linkedCts.Token, req.Database);
                ephemeralConn = opened.Connection;
                ephemeralTunnel = opened.Tunnel;
                execCt = linkedCts.Token;
                conn = opened.Connection;
                provider = opened.Provider;
            }

            if (cachedSchema is null && persistentSession?.InTransaction != true)
            {
                try
                {
                    cachedSchema = await provider.IntrospectSchemaAsync(conn, config, execCt);
                    _appDb.SaveSchemaCache(cachedSchema, effectiveDb ?? cachedSchema.DatabaseName);
                }
                catch (Exception error) { EngineDiagnostics.Failure("Warm schema cache", error, config.Kind); }
            }

            phase = "begin read-only transaction";
            if (config.ReadOnly && provider.SupportsDatabaseEnforcedReadOnly)
                readOnlyTransaction = await provider.BeginReadOnlyTransactionAsync(conn, execCt);

            phase = "prepare statement";
            var batches = config.Kind == DatabaseKind.SqlServer
                ? SplitSqlServerGoBatches(req.Sql)
                : [req.Sql];

            var nonEmptyBatches = batches.Select(b => b.Trim()).Where(b => !string.IsNullOrEmpty(b)).ToList();
            var resultSets = new List<QueryResultSet>();
            var totalRows = 0;
            var totalAffected = 0;
            // Firebird's driver prepares the statement without executing it for KeyInfo alone.
            var readerBehavior = config.Kind == DatabaseKind.Firebird ? CommandBehavior.Default : CommandBehavior.KeyInfo;

            var normalizedSortCol = string.IsNullOrWhiteSpace(req.SortColumn) ? null : req.SortColumn.Trim();
            var normalizedSortDir = normalizedSortCol is null
                ? null
                : string.Equals(req.SortDirection, "desc", StringComparison.OrdinalIgnoreCase) ? "desc" : "asc";
            var serverPagingRequested =
                req.PageSize.HasValue || req.Page > 1 || normalizedSortCol is not null;
            var isSingleReadOnlySelect =
                nonEmptyBatches.Count == 1 && IsSingleReadOnlySelect(nonEmptyBatches[0], config.Kind);
            var filters = req.Filters ?? [];
            var filterSource = isSingleReadOnlySelect
                ? GridFilterSql.WrapSource(SplitTopLevelStatements(nonEmptyBatches[0], config.Kind)[0], config.Kind)
                : null;
            if (filters.Count > 0 && filterSource is null)
                throw new ArgumentException("Apply column filters to a single SELECT with named result columns.");
            var applyServerPaging = (serverPagingRequested || filters.Count > 0) && isSingleReadOnlySelect;

            var effectivePage = applyServerPaging ? Math.Max(1, req.Page) : 1;
            var effectivePageSize = applyServerPaging
                ? Math.Clamp(req.PageSize ?? 100, 1, 10_000)
                : Math.Clamp(req.MaxRows, 1, 50_000);
            var serverPagingApplied = false;

            foreach (var trimmedBatch in nonEmptyBatches)
            {
                var batchStatements = SplitTopLevelStatements(trimmedBatch, config.Kind);
                var commandsToRun = config.Kind == DatabaseKind.Firebird && batchStatements.Count > 1
                    ? batchStatements
                    : [trimmedBatch];

                foreach (var commandSql in commandsToRun)
                {
                    phase = "prepare statement";
                    var cmdStatements = commandsToRun.Count > 1 ? [commandSql] : batchStatements;
                    var isSingleStatement = cmdStatements.Count == 1;
                    var sqlToExecute = commandSql;
                    var batchMaxRows = Math.Clamp(req.MaxRows, 1, 50_000);

                    var filterParameters = new List<(string Name, object Value)>();
                    if (applyServerPaging && isSingleStatement)
                    {
                        var tieBreakers = ResolveStableOrderColumns(cmdStatements[0], cachedSchema, config.Kind);
                        var filteredSql = filters.Count == 0
                            ? cmdStatements[0]
                            : GridFilterSql.Apply(filterSource!, provider, filters, filterParameters);
                        var rewrite = TryBuildPagedSortedSql(
                            filteredSql,
                            config.Kind,
                            provider,
                            (long)(effectivePage - 1) * effectivePageSize,
                            effectivePageSize + 1,
                            normalizedSortCol,
                            normalizedSortDir,
                            tieBreakers);

                        if (!rewrite.Applied && filters.Count > 0)
                            throw new ArgumentException("This query cannot be paged with column filters.");
                        if (rewrite.Applied)
                        {
                            sqlToExecute = rewrite.Sql;
                            batchMaxRows = effectivePageSize;
                            serverPagingApplied = true;
                        }
                    }

                    await using var cmd = conn.CreateCommand();
                    cmd.Transaction = readOnlyTransaction ?? persistentSession?.ManagedTransaction;
                    cmd.CommandText = sqlToExecute;
                    cmd.CommandTimeout = 60;
                    foreach (var (name, value) in filterParameters)
                    {
                        var parameter = cmd.CreateParameter();
                        parameter.ParameterName = name;
                        parameter.Value = value;
                        cmd.Parameters.Add(parameter);
                    }

                    phase = "execute statement";
                    await using var reader = await cmd.ExecuteReaderAsync(readerBehavior, execCt);
                    do
                    {
                        phase = "read columns";
                        var columns = ReadColumns(reader, config.Kind);
                        if (columns.Count == 0) continue;

                        var rows = new List<object?[]>();
                        var truncated = false;

                        phase = "fetch rows";
                        while (await reader.ReadAsync(execCt))
                        {
                            if (rows.Count >= batchMaxRows)
                            {
                                truncated = true;
                                break;
                            }

                            var row = new object?[reader.FieldCount];
                            for (var i = 0; i < reader.FieldCount; i++)
                            {
                                var val = reader.IsDBNull(i) ? null : reader.GetValue(i);
                                row[i] = NormalizeCellValue(val);
                            }
                            rows.Add(row);
                        }

                        var idx = resultSets.Count;
                        var editability = config.ReadOnly
                            ? new EditabilityReport(false, ConnectionSafeguards.WriteBlocked, null, null, [], [])
                            : _gridEdit.AnalyzeEditability(
                            isSingleStatement ? cmdStatements[0] : commandSql,
                            columns,
                            cachedSchema,
                            config.Kind,
                            isSingleStatement);

                        resultSets.Add(new QueryResultSet(
                            idx,
                            $"Result {idx + 1}",
                            columns,
                            rows,
                            0,
                            truncated,
                            editability
                        ));
                        totalRows += rows.Count;
                    }
                    while (await reader.NextResultAsync(execCt));

                    // Read RecordsAffected once per command after draining all result sets (avoids double-counting cumulative counts)
                    if (reader.RecordsAffected > 0)
                    {
                        totalAffected += reader.RecordsAffected;
                    }
                }
            }

            phase = "finalize results";
            SessionStatus? sessionStatus = null;
            if (persistentSession is not null)
            {
                persistentSession.TrackedInTransaction = SqlDialectLexer.UpdateTrackedTransactionState(
                    req.Sql,
                    config.Kind,
                    persistentSession.TrackedInTransaction,
                    persistentSession.AutoCommit);
                sessionStatus = await _sessions.InspectStateAsync(persistentSession, CancellationToken.None);
            }

            sw.Stop();
            var safeToRefresh = isSingleReadOnlySelect && resultSets.Count == 1;

            var primary = resultSets.FirstOrDefault() ?? new QueryResultSet(
                0,
                "Result 1",
                [],
                [],
                totalAffected,
                false,
                new EditabilityReport(false, "Statement executed with no result set.", null, null, [], [])
            );

            var recordedDb = sessionStatus?.Database ?? effectiveDb;
            _appDb.RecordQueryRun(queryId, req.ProjectId, req.ConnectionId, recordedDb, historyFileId, req.Sql, sw.ElapsedMilliseconds, totalRows, null);

            var canPageAndSort = serverPagingApplied && resultSets.Count == 1;

            Log.Information("{DatabaseKind} query completed (read-only {ReadOnly}, {ResultSets} result sets, {Rows} rows, {Affected} affected) in {ElapsedMs} ms",
                config.Kind, config.ReadOnly, resultSets.Count, totalRows, totalAffected, sw.ElapsedMilliseconds);
            return new ExecuteQueryResponse(
                queryId,
                primary.Columns,
                primary.Rows,
                totalAffected,
                sw.ElapsedMilliseconds,
                primary.Truncated,
                primary.Editability,
                null,
                resultSets,
                safeToRefresh,
                canPageAndSort ? effectivePage : 1,
                effectivePageSize,
                canPageAndSort && primary.Truncated,
                canPageAndSort ? normalizedSortCol : null,
                canPageAndSort ? normalizedSortDir : null,
                canPageAndSort,
                Session: sessionStatus,
                CanFilter: canPageAndSort && filterSource is not null &&
                    primary.Columns.Count > 0 && primary.Columns.All(c => !string.IsNullOrWhiteSpace(c.Name)) &&
                    primary.Columns.Select(c => c.Name).Distinct(StringComparer.OrdinalIgnoreCase).Count() == primary.Columns.Count
            );
        }
        catch (Exception ex)
        {
            sw.Stop();
            EngineDiagnostics.Failure("Execute query", ex, config.Kind, phase);
            SessionStatus? errorSessionStatus = null;
            if (persistentSession is not null && sessionLockHeld && !persistentSession.IsClosing)
            {
                try
                {
                    errorSessionStatus = await _sessions.InspectStateAsync(persistentSession, CancellationToken.None);
                }
                catch { }
            }
            var recordedDb = errorSessionStatus?.Database ?? effectiveDb;
            _appDb.RecordQueryRun(queryId, req.ProjectId, req.ConnectionId, recordedDb, historyFileId, req.Sql, sw.ElapsedMilliseconds, 0, ex.Message);
            return new ExecuteQueryResponse(
                queryId,
                [],
                [],
                0,
                sw.ElapsedMilliseconds,
                false,
                new EditabilityReport(false, ex.Message, null, null, [], []),
                ex.Message,
                null,
                false,
                UnreadableCredential: (ex as UnreadableCredentialException)?.Kind,
                Session: errorSessionStatus,
                AzureFirewall: (ex as AzureFirewallException)?.Offer
            );
        }
        finally
        {
            _activeQueries.TryRemove(queryId, out _);
            sessionLinkedCts?.Dispose();
            var brokenSession = persistentSession is not null &&
                !persistentSession.IsClosing &&
                persistentSession.Connection.State != System.Data.ConnectionState.Open
                ? persistentSession
                : null;
            if (sessionLockHeld && persistentSession is not null)
            {
                persistentSession.CurrentQuery = null;
                persistentSession.Exit();
            }
            if (brokenSession is not null)
            {
                await _sessions.InvalidateBrokenSessionAsync(brokenSession);
            }
            try
            {
                if (readOnlyTransaction is not null) await readOnlyTransaction.DisposeAsync();
            }
            finally
            {
                if (ephemeralConn is not null) await ephemeralConn.DisposeAsync();
                ephemeralTunnel?.Dispose();
            }
        }
    }

    public bool CancelQuery(string queryId)
    {
        if (_activeQueries.TryGetValue(queryId, out var cts))
        {
            cts.Cancel();
            return true;
        }
        return false;
    }

    public async Task<GridApplyResponse> ApplyGridChangesAsync(GridChangesetRequest req, bool dryRun, CancellationToken ct)
    {
        var project = _projects.GetProject(req.ProjectId);
        var config = project.Connections.FirstOrDefault(c => c.Id == req.ConnectionId)
            ?? throw new KeyNotFoundException($"Connection '{req.ConnectionId}' not found.");

        if (!dryRun) ConnectionSafeguards.RequireWritable(config);
        if (dryRun)
        {
            var provider = _providers.Resolve(config.Kind);
            var stmts = _gridEdit.BuildStatements(provider, req);
            return new GridApplyResponse(false, 0, stmts);
        }

        // If the tab's persistent session has an active transaction (or manual autocommit=off),
        // apply grid writes inside that session's transaction using a savepoint so Rollback/Commit stay consistent.
        if (!string.IsNullOrWhiteSpace(req.SessionId))
        {
            var openSession = _sessions.TryGetOpenSession(req.SessionId, req.ProjectId, req.ConnectionId, req.Database, config);
            if (openSession is not null && await openSession.TryEnterAsync(ct))
            {
                var shouldInvalidate = false;
                try
                {
                    using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, openSession.ClosingToken);
                    var currentStatus = await _sessions.InspectStateAsync(openSession, linked.Token);

                    if (openSession.TransactionAborted)
                    {
                        var stmts = _gridEdit.BuildStatements(openSession.Provider, req);
                        return new GridApplyResponse(
                            false,
                            0,
                            stmts,
                            "Active transaction is in an aborted state. Roll back the transaction before applying grid edits.",
                            currentStatus);
                    }

                    if (openSession.InTransaction || !openSession.AutoCommit)
                    {
                        if (!openSession.InTransaction)
                        {
                            await _sessions.ExecuteTransactionActionAsync(openSession, "begin", null, linked.Token);
                        }

                        var txResult = await _gridEdit.ApplyChangesetInActiveTransactionAsync(
                            openSession.Connection,
                            openSession.Provider,
                            config.Kind,
                            openSession.ManagedTransaction,
                            req,
                            linked.Token);
                        var updatedStatus = await _sessions.InspectStateAsync(openSession, CancellationToken.None);
                        return txResult with { Session = updatedStatus };
                    }
                }
                catch
                {
                    shouldInvalidate = openSession.Connection.State != System.Data.ConnectionState.Open;
                    throw;
                }
                finally
                {
                    openSession.Exit();
                    if (shouldInvalidate)
                    {
                        await _sessions.InvalidateBrokenSessionAsync(openSession);
                    }
                }
            }
        }

        var (conn, resolvedProvider, tunnel) = await OpenConnectionAsync(project, config, ct, req.Database);
        using (tunnel)
        await using (conn)
        {
            return await _gridEdit.ApplyChangesetAsync(conn, resolvedProvider, req, dryRun: false, ct);
        }
    }

    private static List<ResultColumnInfo> ReadColumns(DbDataReader reader, DatabaseKind kind)
    {
        var result = new List<ResultColumnInfo>();
        if (reader.FieldCount == 0) return result;

        try
        {
            var schemaCols = reader.GetColumnSchema();
            for (var i = 0; i < schemaCols.Count; i++)
            {
                var c = schemaCols[i];
                result.Add(new ResultColumnInfo(
                    i,
                    c.ColumnName,
                    c.DataTypeName ?? c.DataType?.Name ?? "TEXT",
                    c.BaseSchemaName,
                    c.BaseTableName,
                    c.BaseColumnName,
                    c.IsKey == true,
                    c.IsUnique == true,
                    c.IsReadOnly == true,
                    c.IsAutoIncrement == true,
                    c.AllowDBNull != false
                ));
            }
            return result;
        }
        catch (Exception error)
        {
            EngineDiagnostics.Failure("Read detailed column metadata", error, kind);
            for (var i = 0; i < reader.FieldCount; i++)
            {
                result.Add(new ResultColumnInfo(
                    i,
                    reader.GetName(i),
                    reader.GetDataTypeName(i),
                    null, null, reader.GetName(i),
                    false, false, false, false, true
                ));
            }
            return result;
        }
    }

    private static object? NormalizeCellValue(object? value) => value switch
    {
        null => null,
        byte[] bytes => $"0x{Convert.ToHexString(bytes.AsSpan(0, Math.Min(bytes.Length, 32)))}" + (bytes.Length > 32 ? $"... ({bytes.Length} B)" : ""),
        DateTime dt => dt.ToString("O"),
        DateTimeOffset dto => dto.ToString("O"),
        Guid g => g.ToString(),
        _ => value
    };

    /// <summary>
    /// Splits T-SQL scripts on standalone GO lines only when outside string literals,
    /// quoted/bracketed identifiers, and single-line or nested block comments.
    /// </summary>
    public static List<string> SplitSqlServerGoBatches(string sql)
    {
        var batches = new List<string>();
        var current = new StringBuilder();
        var inSingleQuote = false;
        var inDoubleQuote = false;
        var inBracket = false;
        var blockCommentDepth = 0;

        var lines = sql.Split(["\r\n", "\n"], StringSplitOptions.None);
        foreach (var line in lines)
        {
            var neutralAtLineStart = !inSingleQuote && !inDoubleQuote && !inBracket && blockCommentDepth == 0;
            if (neutralAtLineStart && IsStandaloneGoLine(line))
            {
                if (current.Length > 0)
                {
                    batches.Add(current.ToString());
                    current.Clear();
                }
                continue;
            }

            // Advance lexical state across the line
            for (var i = 0; i < line.Length; i++)
            {
                var ch = line[i];
                var next = i + 1 < line.Length ? line[i + 1] : '\0';

                if (blockCommentDepth > 0)
                {
                    if (ch == '/' && next == '*') { blockCommentDepth++; i++; }
                    else if (ch == '*' && next == '/') { blockCommentDepth--; i++; }
                    continue;
                }

                if (inSingleQuote)
                {
                    if (ch == '\'' && next == '\'') { i++; continue; }
                    if (ch == '\'') inSingleQuote = false;
                    continue;
                }

                if (inDoubleQuote)
                {
                    if (ch == '"' && next == '"') { i++; continue; }
                    if (ch == '"') inDoubleQuote = false;
                    continue;
                }

                if (inBracket)
                {
                    if (ch == ']' && next == ']') { i++; continue; }
                    if (ch == ']') inBracket = false;
                    continue;
                }

                if (ch == '-' && next == '-') break; // rest of line is comment
                if (ch == '/' && next == '*') { blockCommentDepth++; i++; continue; }
                if (ch == '\'') { inSingleQuote = true; continue; }
                if (ch == '"') { inDoubleQuote = true; continue; }
                if (ch == '[') { inBracket = true; continue; }
            }

            current.AppendLine(line);
        }

        if (current.Length > 0)
        {
            batches.Add(current.ToString());
        }

        return batches.Count > 0 ? batches : [sql];
    }

    private static bool IsStandaloneGoLine(string line)
    {
        var span = line.AsSpan().TrimStart();
        if (span.Length < 2) return false;
        if (!span[..2].Equals("GO", StringComparison.OrdinalIgnoreCase)) return false;
        var rest = span[2..];
        if (rest.Length == 0) return true;
        if (!char.IsWhiteSpace(rest[0]) && rest[0] != ';') return false;
        var afterWs = rest.TrimStart();
        if (afterWs.Length == 0) return true;
        if (afterWs.StartsWith("--")) return true;
        if (afterWs.Length == 1 && afterWs[0] == ';') return true;
        return false;
    }

    public static List<string> SplitTopLevelStatements(string sql, DatabaseKind kind = DatabaseKind.Sqlite)
        => SqlDialectLexer.SplitTopLevelStatements(sql, kind);

    public static bool IsSingleReadOnlySelect(string batchSql, DatabaseKind kind = DatabaseKind.Sqlite)
    {
        var statements = SplitTopLevelStatements(batchSql, kind);
        if (statements.Count != 1) return false;

        var stripped = SqlDialectLexer.StripCommentsAndLiterals(statements[0], kind).TrimStart();
        var startsWithSelect = stripped.StartsWith("SELECT", StringComparison.OrdinalIgnoreCase) &&
            (stripped.Length == 6 || !char.IsLetterOrDigit(stripped[6]) && stripped[6] != '_');
        var startsWithCte = stripped.StartsWith("WITH", StringComparison.OrdinalIgnoreCase) &&
            (stripped.Length == 4 || !char.IsLetterOrDigit(stripped[4]) && stripped[4] != '_');

        if (!startsWithSelect && !startsWithCte) return false;

        return !WriteOrDdlKeywordRegex().IsMatch(stripped);
    }

    public sealed record PagedSqlRewriteResult(string Sql, bool Applied);

    /// <summary>
    /// Rewrites a single read-only SELECT/CTE query to apply server-side ORDER BY and pagination.
    /// Returns Applied = false with the original SQL whenever a dialect-safe rewrite is unsupported
    /// (for example SQL Server CTEs with TOP, or SQL Server derived tables with unnamed/duplicate columns).
    /// </summary>
    public static string BuildPagedSortedSql(
        string sql,
        DatabaseKind kind,
        IDatabaseProvider provider,
        long offset,
        int fetchCount,
        string? sortColumn,
        string? sortDirection,
        IReadOnlyList<string>? tieBreakerColumns = null)
        => TryBuildPagedSortedSql(sql, kind, provider, offset, fetchCount, sortColumn, sortDirection, tieBreakerColumns).Sql;

    public static PagedSqlRewriteResult TryBuildPagedSortedSql(
        string sql,
        DatabaseKind kind,
        IDatabaseProvider provider,
        long offset,
        int fetchCount,
        string? sortColumn,
        string? sortDirection,
        IReadOnlyList<string>? tieBreakerColumns = null)
    {
        var clean = sql.Trim().TrimEnd(';').Trim();
        var tokens = SqlDialectLexer.TokenizeTopLevelWords(clean, kind);

        var hasSort = !string.IsNullOrWhiteSpace(sortColumn);
        var dir = string.Equals(sortDirection, "desc", StringComparison.OrdinalIgnoreCase) ? "DESC" : "ASC";
        var quotedSortCol = hasSort ? provider.QuoteIdentifier(sortColumn!) : null;

        var extraTieBreakers = (tieBreakerColumns ?? [])
            .Where(c => !string.IsNullOrWhiteSpace(c))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Where(c => !hasSort || !c.Equals(sortColumn, StringComparison.OrdinalIgnoreCase))
            .ToList();

        var startsWithWith = tokens.Count > 0 && tokens[0].Text.Equals("WITH", StringComparison.OrdinalIgnoreCase);
        var hasSetOp = false;
        var hasPagingClause = false;
        var lastOrderByIndex = -1;

        for (var i = 0; i < tokens.Count; i++)
        {
            var t = tokens[i].Text;
            if (t.Equals("UNION", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase))
            {
                hasSetOp = true;
            }
            else if (t.Equals("LIMIT", StringComparison.OrdinalIgnoreCase) ||
                     t.Equals("OFFSET", StringComparison.OrdinalIgnoreCase) ||
                     t.Equals("FETCH", StringComparison.OrdinalIgnoreCase) ||
                     t.Equals("ROWS", StringComparison.OrdinalIgnoreCase))
            {
                hasPagingClause = true;
            }
            else if (t.Equals("TOP", StringComparison.OrdinalIgnoreCase) ||
                     t.Equals("FIRST", StringComparison.OrdinalIgnoreCase) ||
                     t.Equals("SKIP", StringComparison.OrdinalIgnoreCase))
            {
                if (i > 0 && (tokens[i - 1].Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase) ||
                              tokens[i - 1].Text.Equals("DISTINCT", StringComparison.OrdinalIgnoreCase) ||
                              tokens[i - 1].Text.Equals("ALL", StringComparison.OrdinalIgnoreCase)))
                {
                    hasPagingClause = true;
                }
            }
            else if (t.Equals("ORDER", StringComparison.OrdinalIgnoreCase) &&
                     i + 1 < tokens.Count &&
                     tokens[i + 1].Text.Equals("BY", StringComparison.OrdinalIgnoreCase))
            {
                lastOrderByIndex = tokens[i].StartIndex;
            }
        }

        // Direct rewrite when there is no existing top-level paging clause and no set op (preserves KeyInfo editability!)
        if (!hasPagingClause && !hasSetOp)
        {
            string baseSql;
            bool hasOrderBy;
            if (hasSort)
            {
                var withoutOrder = lastOrderByIndex >= 0 ? clean[..lastOrderByIndex].TrimEnd() : clean;
                var orderExpr = BuildOrderByExpression(provider, quotedSortCol!, dir, extraTieBreakers);
                baseSql = AppendClause(withoutOrder, $"ORDER BY {orderExpr}", kind);
                hasOrderBy = true;
            }
            else if (lastOrderByIndex >= 0)
            {
                baseSql = clean;
                if (extraTieBreakers.Count > 0)
                {
                    var orderTailTokens = SqlDialectLexer.TokenizeTopLevelWords(clean[lastOrderByIndex..], kind)
                        .Select(tok => tok.Text)
                        .ToHashSet(StringComparer.OrdinalIgnoreCase);
                    var missingTieBreakers = extraTieBreakers
                        .Where(tb => !orderTailTokens.Contains(tb))
                        .ToList();
                    if (missingTieBreakers.Count > 0)
                    {
                        var extraExpr = string.Join(", ", missingTieBreakers.Select(tb => $"{provider.QuoteIdentifier(tb)} ASC"));
                        baseSql = AppendClause(baseSql, $", {extraExpr}", kind);
                    }
                }
                hasOrderBy = true;
            }
            else if (extraTieBreakers.Count > 0)
            {
                var orderExpr = string.Join(", ", extraTieBreakers.Select(tb => $"{provider.QuoteIdentifier(tb)} ASC"));
                baseSql = AppendClause(clean, $"ORDER BY {orderExpr}", kind);
                hasOrderBy = true;
            }
            else
            {
                baseSql = clean;
                hasOrderBy = false;
            }

            return new PagedSqlRewriteResult(
                AppendDialectPaging(baseSql, kind, offset, fetchCount, hasOrderBy),
                Applied: true);
        }

        // Direct rewrite for set-op queries without existing paging clauses on dialects that allow trailing LIMIT/ROWS,
        // or on SQL Server when an explicit ORDER BY is available (SQL Server rejects ORDER BY (SELECT NULL) on UNION).
        if (!hasPagingClause && hasSetOp)
        {
            if (kind != DatabaseKind.SqlServer)
            {
                string baseSql;
                if (hasSort)
                {
                    var withoutOrder = lastOrderByIndex >= 0 ? clean[..lastOrderByIndex].TrimEnd() : clean;
                    baseSql = AppendClause(withoutOrder, $"ORDER BY {quotedSortCol} {dir}", kind);
                }
                else
                {
                    baseSql = clean;
                }

                return new PagedSqlRewriteResult(
                    AppendDialectPaging(baseSql, kind, offset, fetchCount, hasOrderBy: hasSort || lastOrderByIndex >= 0),
                    Applied: true);
            }

            if (hasSort || lastOrderByIndex >= 0)
            {
                var baseSql = hasSort
                    ? AppendClause(lastOrderByIndex >= 0 ? clean[..lastOrderByIndex].TrimEnd() : clean, $"ORDER BY {quotedSortCol} {dir}", kind)
                    : clean;
                return new PagedSqlRewriteResult(
                    AppendDialectPaging(baseSql, kind, offset, fetchCount, hasOrderBy: true),
                    Applied: true);
            }
        }

        // SQL Server does not permit a WITH CTE inside a derived table subquery
        if (startsWithWith && kind == DatabaseKind.SqlServer)
        {
            return new PagedSqlRewriteResult(clean, Applied: false);
        }

        // Complex query (already has LIMIT/TOP/FIRST/OFFSET/FETCH or SQL Server unsorted UNION) -> wrap as derived table
        // Strip top-level ORDER BY inside derived table on SQL Server if no TOP/OFFSET/FETCH is present
        var innerSql = clean;
        if (kind == DatabaseKind.SqlServer && !hasPagingClause && lastOrderByIndex >= 0)
        {
            innerSql = clean[..lastOrderByIndex].TrimEnd();
        }

        // SQL Server requires all derived table columns to have unique explicit names
        if (kind == DatabaseKind.SqlServer && !CanWrapInSqlServerDerivedTable(innerSql))
        {
            return new PagedSqlRewriteResult(clean, Applied: false);
        }

        var alias = kind == DatabaseKind.Firebird ? provider.QuoteIdentifier("_dbexp_page") : "_dbexp_page";
        var wrapped = SqlDialectLexer.EndsInLineComment(innerSql, kind)
            ? $"SELECT * FROM ({innerSql}\n) {alias}"
            : $"SELECT * FROM ({innerSql}) {alias}";

        if (hasSort)
        {
            var orderExpr = BuildOrderByExpression(provider, quotedSortCol!, dir, extraTieBreakers);
            wrapped = AppendClause(wrapped, $"ORDER BY {orderExpr}", kind);
            return new PagedSqlRewriteResult(
                AppendDialectPaging(wrapped, kind, offset, fetchCount, hasOrderBy: true),
                Applied: true);
        }

        if (extraTieBreakers.Count > 0)
        {
            var orderExpr = string.Join(", ", extraTieBreakers.Select(tb => $"{provider.QuoteIdentifier(tb)} ASC"));
            wrapped = AppendClause(wrapped, $"ORDER BY {orderExpr}", kind);
            return new PagedSqlRewriteResult(
                AppendDialectPaging(wrapped, kind, offset, fetchCount, hasOrderBy: true),
                Applied: true);
        }

        return new PagedSqlRewriteResult(
            AppendDialectPaging(wrapped, kind, offset, fetchCount, hasOrderBy: false),
            Applied: true);
    }

    private static string BuildOrderByExpression(
        IDatabaseProvider provider,
        string quotedPrimaryColumn,
        string direction,
        IReadOnlyList<string> tieBreakers)
    {
        if (tieBreakers.Count == 0)
        {
            return $"{quotedPrimaryColumn} {direction}";
        }
        var extra = string.Join(", ", tieBreakers.Select(tb => $"{provider.QuoteIdentifier(tb)} ASC"));
        return $"{quotedPrimaryColumn} {direction}, {extra}";
    }

    private static string AppendClause(string sql, string clause, DatabaseKind kind = DatabaseKind.Sqlite)
        => SqlDialectLexer.EndsInLineComment(sql, kind) ? $"{sql}\n{clause}" : $"{sql} {clause}";

    private static string AppendDialectPaging(string sql, DatabaseKind kind, long offset, int fetchCount, bool hasOrderBy)
    {
        var pagingClause = kind switch
        {
            DatabaseKind.SqlServer => hasOrderBy
                ? $"OFFSET {offset} ROWS FETCH NEXT {fetchCount} ROWS ONLY"
                : $"ORDER BY (SELECT NULL) OFFSET {offset} ROWS FETCH NEXT {fetchCount} ROWS ONLY",
            DatabaseKind.Firebird => $"ROWS {offset + 1} TO {offset + fetchCount}",
            _ => $"LIMIT {fetchCount} OFFSET {offset}"
        };
        return AppendClause(sql, pagingClause, kind);
    }

    /// <summary>
    /// Verifies that a SQL Server query can safely be wrapped as a derived table
    /// (every projected column has an explicit, unique name — e.g. rejecting `SELECT 1 UNION ALL SELECT 2`
    /// or multi-table `SELECT *` joins that can produce duplicate column names).
    /// </summary>
    public static bool CanWrapInSqlServerDerivedTable(string sql)
    {
        var clean = sql.Trim().TrimEnd(';').Trim();
        var tokens = SqlDialectLexer.TokenizeTopLevelWords(clean, DatabaseKind.SqlServer);
        if (tokens.Count == 0 || !tokens[0].Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var hasJoin = tokens.Any(t => t.Text.Equals("JOIN", StringComparison.OrdinalIgnoreCase));
        var selectListSpan = ExtractFirstSelectProjectionSpan(clean, tokens);
        if (string.IsNullOrWhiteSpace(selectListSpan)) return false;

        var items = SplitTopLevelCommaItems(selectListSpan);
        if (items.Count == 0) return false;

        var seenNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var rawItem in items)
        {
            var item = StripComments(rawItem, DatabaseKind.SqlServer).Trim();
            if (string.IsNullOrEmpty(item)) return false;

            if (item == "*" || item.EndsWith(".*", StringComparison.Ordinal))
            {
                if (hasJoin || HasTopLevelCommaAfterFrom(clean, tokens)) return false;
                continue;
            }

            var colName = TryExtractProjectedColumnName(item);
            if (string.IsNullOrWhiteSpace(colName)) return false;
            if (!seenNames.Add(colName)) return false;
        }

        return true;
    }

    /// <summary>
    /// Resolves primary key column(s) from the cached schema for a simple single-table SELECT
    /// so offset pagination uses a deterministic order and breaks ties on duplicate sort values.
    /// </summary>
    public static List<string> ResolveStableOrderColumns(string sql, DatabaseSchemaResponse? cachedSchema, DatabaseKind kind = DatabaseKind.Sqlite)
    {
        if (cachedSchema is null || cachedSchema.Objects.Count == 0) return [];

        var clean = sql.Trim().TrimEnd(';').Trim();
        var tokens = SqlDialectLexer.TokenizeTopLevelWords(clean, kind);
        if (tokens.Count == 0 || !tokens[0].Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase))
        {
            return [];
        }

        var fromTokenIdx = -1;
        for (var i = 0; i < tokens.Count; i++)
        {
            var t = tokens[i].Text;
            if (t.Equals("DISTINCT", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("JOIN", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("UNION", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("HAVING", StringComparison.OrdinalIgnoreCase))
            {
                return [];
            }
            if (t.Equals("GROUP", StringComparison.OrdinalIgnoreCase) &&
                i + 1 < tokens.Count &&
                tokens[i + 1].Text.Equals("BY", StringComparison.OrdinalIgnoreCase))
            {
                return [];
            }
            if (fromTokenIdx < 0 && t.Equals("FROM", StringComparison.OrdinalIgnoreCase))
            {
                fromTokenIdx = i;
            }
        }

        if (fromTokenIdx < 0 || HasTopLevelCommaAfterFrom(clean, tokens))
        {
            return [];
        }

        var (targetSchema, targetTable) = ExtractSingleFromTable(clean, tokens[fromTokenIdx].EndIndex, kind);
        if (string.IsNullOrWhiteSpace(targetTable)) return [];

        var schemaTable = cachedSchema.Objects.FirstOrDefault(o =>
            o.Name.Equals(targetTable, StringComparison.OrdinalIgnoreCase) &&
            (string.IsNullOrWhiteSpace(targetSchema) || o.Schema.Equals(targetSchema, StringComparison.OrdinalIgnoreCase)));
        if (schemaTable is null || schemaTable.ObjectType.Equals("VIEW", StringComparison.OrdinalIgnoreCase))
        {
            return [];
        }

        var pkCols = schemaTable.Columns
            .Where(c => c.IsPrimaryKey)
            .Select(c => c.Name)
            .ToList();
        if (pkCols.Count == 0) return [];

        // Verify all PK columns are projected under their own column names (via * or explicit projection)
        var selectSpan = ExtractFirstSelectProjectionSpan(clean, tokens);
        if (string.IsNullOrWhiteSpace(selectSpan)) return [];
        var items = SplitTopLevelCommaItems(selectSpan);

        var hasWildcard = false;
        var projectedNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var rawItem in items)
        {
            var item = StripComments(rawItem, kind).Trim();
            if (item == "*" || item.EndsWith(".*", StringComparison.Ordinal))
            {
                hasWildcard = true;
                break;
            }
            var colName = TryExtractProjectedColumnName(item);
            if (!string.IsNullOrWhiteSpace(colName))
            {
                projectedNames.Add(colName);
            }
        }

        if (!hasWildcard && !pkCols.All(pk => projectedNames.Contains(pk)))
        {
            return [];
        }

        return pkCols;
    }

    private static string ExtractFirstSelectProjectionSpan(string sql, List<TopLevelSqlToken> tokens)
    {
        if (tokens.Count == 0 || !tokens[0].Text.Equals("SELECT", StringComparison.OrdinalIgnoreCase))
            return string.Empty;

        var startPos = tokens[0].EndIndex;
        var idx = 1;

        // Skip leading SELECT modifiers: DISTINCT / ALL / TOP n [PERCENT] [WITH TIES] / FIRST n / SKIP n
        while (idx < tokens.Count)
        {
            var t = tokens[idx].Text;
            if (t.Equals("DISTINCT", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("ALL", StringComparison.OrdinalIgnoreCase))
            {
                startPos = tokens[idx].EndIndex;
                idx++;
                continue;
            }
            if (t.Equals("TOP", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("FIRST", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("SKIP", StringComparison.OrdinalIgnoreCase))
            {
                var afterKeyword = SkipLeadingCountExpression(sql, tokens[idx].EndIndex);
                startPos = afterKeyword;
                while (idx < tokens.Count && tokens[idx].StartIndex < startPos) idx++;
                if (idx < tokens.Count && tokens[idx].Text.Equals("PERCENT", StringComparison.OrdinalIgnoreCase))
                {
                    startPos = tokens[idx].EndIndex;
                    idx++;
                }
                if (idx + 1 < tokens.Count &&
                    tokens[idx].Text.Equals("WITH", StringComparison.OrdinalIgnoreCase) &&
                    tokens[idx + 1].Text.Equals("TIES", StringComparison.OrdinalIgnoreCase))
                {
                    startPos = tokens[idx + 1].EndIndex;
                    idx += 2;
                }
                continue;
            }
            break;
        }

        var endPos = sql.Length;
        for (var i = idx; i < tokens.Count; i++)
        {
            var t = tokens[i].Text;
            if (t.Equals("FROM", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("UNION", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("WHERE", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("ORDER", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("GROUP", StringComparison.OrdinalIgnoreCase))
            {
                endPos = tokens[i].StartIndex;
                break;
            }
        }

        return endPos > startPos ? sql[startPos..endPos].Trim() : string.Empty;
    }

    private static int SkipLeadingCountExpression(string sql, int pos)
    {
        var i = pos;
        while (i < sql.Length && char.IsWhiteSpace(sql[i])) i++;
        if (i >= sql.Length) return i;
        if (sql[i] == '(')
        {
            var depth = 0;
            while (i < sql.Length)
            {
                if (sql[i] == '(') depth++;
                else if (sql[i] == ')') { depth--; i++; if (depth == 0) break; continue; }
                i++;
            }
            return i;
        }
        while (i < sql.Length && (char.IsDigit(sql[i]) || sql[i] == '.')) i++;
        return i;
    }

    private static List<string> SplitTopLevelCommaItems(string segment)
    {
        var items = new List<string>();
        var depth = 0;
        var inSingle = false;
        var inDouble = false;
        var inBacktick = false;
        var inBracket = false;
        var start = 0;

        for (var i = 0; i < segment.Length; i++)
        {
            var ch = segment[i];
            var next = i + 1 < segment.Length ? segment[i + 1] : '\0';
            if (inSingle) { if (ch == '\'' && next == '\'') i++; else if (ch == '\'') inSingle = false; continue; }
            if (inDouble) { if (ch == '"' && next == '"') i++; else if (ch == '"') inDouble = false; continue; }
            if (inBacktick) { if (ch == '`' && next == '`') i++; else if (ch == '`') inBacktick = false; continue; }
            if (inBracket) { if (ch == ']' && next == ']') i++; else if (ch == ']') inBracket = false; continue; }

            if (ch == '\'') { inSingle = true; continue; }
            if (ch == '"') { inDouble = true; continue; }
            if (ch == '`') { inBacktick = true; continue; }
            if (ch == '[') { inBracket = true; continue; }
            if (ch == '(') { depth++; continue; }
            if (ch == ')') { depth = Math.Max(0, depth - 1); continue; }

            if (depth == 0 && ch == ',')
            {
                items.Add(segment[start..i].Trim());
                start = i + 1;
            }
        }

        var tail = segment[start..].Trim();
        if (!string.IsNullOrEmpty(tail)) items.Add(tail);
        return items;
    }

    private static string? TryExtractProjectedColumnName(string projection)
    {
        // T-SQL `alias = expr`
        var eqAlias = TSqlEqualsAliasRegex().Match(projection);
        if (eqAlias.Success)
        {
            return UnquoteIdentifier(eqAlias.Groups["alias"].Value);
        }

        // Explicit `... AS alias` at top level
        var asMatch = ExplicitAsAliasRegex().Match(projection);
        if (asMatch.Success)
        {
            return UnquoteIdentifier(asMatch.Groups["alias"].Value);
        }

        // Bare or table-qualified column reference: `col`, `t.col`, `[dbo].[t].[col]`
        var simpleCol = SimpleColumnRefRegex().Match(projection);
        if (simpleCol.Success)
        {
            return UnquoteIdentifier(simpleCol.Groups["col"].Value);
        }

        // Implicit trailing alias after expression/literal: `1 col_name`, `COUNT(*) cnt`
        var implicitAlias = ImplicitTrailingAliasRegex().Match(projection);
        if (implicitAlias.Success)
        {
            var candidate = UnquoteIdentifier(implicitAlias.Groups["alias"].Value);
            if (!SqlNonAliasKeywords.Contains(candidate))
            {
                return candidate;
            }
        }

        return null;
    }

    private static readonly HashSet<string> SqlNonAliasKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "END", "NULL", "TRUE", "FALSE", "AND", "OR", "NOT", "IS", "IN", "LIKE", "BETWEEN", "CASE", "WHEN", "THEN", "ELSE"
    };

    private static bool HasTopLevelCommaAfterFrom(string sql, List<TopLevelSqlToken> tokens)
    {
        var fromIdx = tokens.FindIndex(t => t.Text.Equals("FROM", StringComparison.OrdinalIgnoreCase));
        if (fromIdx < 0) return false;
        var fromEnd = tokens[fromIdx].EndIndex;
        var clauseEnd = sql.Length;
        for (var i = fromIdx + 1; i < tokens.Count; i++)
        {
            var t = tokens[i].Text;
            if (t.Equals("WHERE", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("GROUP", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("ORDER", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("HAVING", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("LIMIT", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("OFFSET", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("UNION", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("INTERSECT", StringComparison.OrdinalIgnoreCase) ||
                t.Equals("EXCEPT", StringComparison.OrdinalIgnoreCase))
            {
                clauseEnd = tokens[i].StartIndex;
                break;
            }
        }
        return SplitTopLevelCommaItems(sql[fromEnd..clauseEnd]).Count > 1;
    }

    private static (string? Schema, string? Table) ExtractSingleFromTable(string sql, int afterFromPos, DatabaseKind kind = DatabaseKind.Sqlite)
    {
        var rest = StripComments(sql[afterFromPos..], kind).TrimStart();
        if (string.IsNullOrEmpty(rest) || rest[0] == '(') return (null, null);

        var match = FromTableIdentifierRegex().Match(rest);
        if (!match.Success) return (null, null);

        var parts = new List<string>();
        foreach (Group g in new[] { match.Groups["p1"], match.Groups["p2"], match.Groups["p3"] })
        {
            if (g.Success && !string.IsNullOrWhiteSpace(g.Value))
            {
                parts.Add(UnquoteIdentifier(g.Value));
            }
        }

        return parts.Count switch
        {
            1 => (null, parts[0]),
            2 => (parts[0], parts[1]),
            3 => (parts[1], parts[2]),
            _ => (null, null)
        };
    }

    private static string UnquoteIdentifier(string ident)
    {
        var s = ident.Trim();
        if (s.Length >= 2)
        {
            if (s[0] == '[' && s[^1] == ']') return s[1..^1].Replace("]]", "]");
            if (s[0] == '"' && s[^1] == '"') return s[1..^1].Replace("\"\"", "\"");
            if (s[0] == '`' && s[^1] == '`') return s[1..^1].Replace("``", "`");
        }
        return s;
    }

    private static string StripComments(string sql, DatabaseKind kind = DatabaseKind.Sqlite)
        => SqlDialectLexer.StripComments(sql, kind);

    [GeneratedRegex(@"\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|EXEC|EXECUTE|CALL|INTO)\b", RegexOptions.IgnoreCase)]
    private static partial Regex WriteOrDdlKeywordRegex();

    [GeneratedRegex(@"^(?<alias>\[[^\]]+\]|""[^""]+""|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*=\s*.+$", RegexOptions.Singleline)]
    private static partial Regex TSqlEqualsAliasRegex();

    [GeneratedRegex(@"\s+AS\s+(?<alias>\[[^\]]+\]|""[^""]+""|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*$", RegexOptions.IgnoreCase | RegexOptions.Singleline)]
    private static partial Regex ExplicitAsAliasRegex();

    [GeneratedRegex(@"^(?:(?:\[[^\]]+\]|""[^""]+""|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)*(?<col>\[[^\]]+\]|""[^""]+""|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)$")]
    private static partial Regex SimpleColumnRefRegex();

    [GeneratedRegex(@"[\)\]\""`'0-9A-Za-z_]\s+(?<alias>\[[^\]]+\]|""[^""]+""|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*$", RegexOptions.Singleline)]
    private static partial Regex ImplicitTrailingAliasRegex();

    [GeneratedRegex(@"^(?<p1>\[[^\]]+\]|""[^""]+""|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)(?:\s*\.\s*(?<p2>\[[^\]]+\]|""[^""]+""|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*))?(?:\s*\.\s*(?<p3>\[[^\]]+\]|""[^""]+""|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*))?")]
    private static partial Regex FromTableIdentifierRegex();
}
