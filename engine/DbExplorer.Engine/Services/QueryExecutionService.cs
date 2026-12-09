using System.Collections.Concurrent;
using System.Data.Common;
using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using Microsoft.Data.Sqlite;

namespace DbExplorer.Engine.Services;

public sealed partial class QueryExecutionService
{
    private readonly ProjectService _projects;
    private readonly AppDatabase _appDb;
    private readonly ProviderRegistry _providers;
    private readonly SshTunnelManager _tunnels;
    private readonly GridEditEngine _gridEdit;
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _activeQueries = new();

    public QueryExecutionService(
        ProjectService projects,
        AppDatabase appDb,
        ProviderRegistry providers,
        SshTunnelManager tunnels,
        GridEditEngine gridEdit)
    {
        _projects = projects;
        _appDb = appDb;
        _providers = providers;
        _tunnels = tunnels;
        _gridEdit = gridEdit;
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

        var password = _appDb.GetSecret(config.SecretRef);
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
            var conn = provider.CreateReadOnlyConnection(config, password, hostOverride, portOverride, databaseOverride);
            await conn.OpenAsync(ct);
            return (conn, provider, lease);
        }
        catch
        {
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
        var password = _appDb.GetSecret(config.SecretRef);
        return await OpenConnectionWithPasswordAsync(project, config, password, ct, databaseOverride);
    }

    private async Task<(DbConnection Connection, IDatabaseProvider Provider, TunnelLease? Tunnel)> OpenConnectionWithPasswordAsync(
        ProjectManifest project,
        ConnectionConfig config,
        string? password,
        CancellationToken ct,
        string? databaseOverride = null)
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
            var conn = provider.CreateConnection(config, password, hostOverride, portOverride, databaseOverride);
            await conn.OpenAsync(ct);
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

        string? password = req.Password;
        if (string.IsNullOrEmpty(password))
        {
            var secretRef = !string.IsNullOrWhiteSpace(config.Id)
                ? project.Connections.FirstOrDefault(c => c.Id == config.Id)?.SecretRef ?? config.SecretRef
                : config.SecretRef;
            password = _appDb.GetSecret(secretRef);
        }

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

        var password = _appDb.GetSecret(config.SecretRef);
        return await TestConnectionCoreAsync(project, config, password, ct);
    }

    public async Task<ConnectionTestResponse> TestAdHocConnectionAsync(string projectId, UpsertConnectionRequest req, CancellationToken ct)
    {
        var project = _projects.GetProject(projectId);
        var config = req.Connection;

        string? password = req.Password;
        if (string.IsNullOrEmpty(password))
        {
            var secretRef = !string.IsNullOrWhiteSpace(config.Id)
                ? project.Connections.FirstOrDefault(c => c.Id == config.Id)?.SecretRef ?? config.SecretRef
                : config.SecretRef;
            password = _appDb.GetSecret(secretRef);
        }

        return await TestConnectionCoreAsync(project, config, password, ct);
    }

    private async Task<ConnectionTestResponse> TestConnectionCoreAsync(
        ProjectManifest project,
        ConnectionConfig config,
        string? password,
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
                    Mode = isMemory ? SqliteOpenMode.Memory : SqliteOpenMode.ReadWrite
                };
                await using var sqliteConn = new SqliteConnection(builder.ToString());
                await sqliteConn.OpenAsync(ct);
                sw.Stop();
                return new ConnectionTestResponse(true, "Connected successfully.", sw.ElapsedMilliseconds, sqliteConn.ServerVersion);
            }

            var (conn, _, tunnel) = await OpenConnectionWithPasswordAsync(project, config, password, ct);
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
            return new ConnectionTestResponse(false, ex.Message, sw.ElapsedMilliseconds);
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

        if (!string.IsNullOrWhiteSpace(req.FileId))
        {
            _appDb.RecordFileSnapshot(req.ProjectId, req.FileId, req.Sql, "execute");
        }

        var effectiveDb = ResolveEffectiveDatabase(config, req.Database);
        var queryId = string.IsNullOrWhiteSpace(req.QueryId) ? $"q_{Guid.NewGuid():N}" : req.QueryId;
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(httpCt);
        _activeQueries[queryId] = linkedCts;
        var sw = Stopwatch.StartNew();

        try
        {
            var cachedSchema = _appDb.GetCachedSchema(config.Id, effectiveDb);
            var (conn, provider, tunnel) = await OpenConnectionAsync(project, config, linkedCts.Token, req.Database);
            using (tunnel)
            await using (conn)
            {
                if (cachedSchema is null)
                {
                    try
                    {
                        cachedSchema = await provider.IntrospectSchemaAsync(conn, config, linkedCts.Token);
                        _appDb.SaveSchemaCache(cachedSchema, effectiveDb ?? cachedSchema.DatabaseName);
                    }
                    catch { /* Schema cache warm-up is best-effort */ }
                }

                var batches = config.Kind == DatabaseKind.SqlServer
                    ? SplitSqlServerGoBatches(req.Sql)
                    : [req.Sql];

                var nonEmptyBatches = batches.Select(b => b.Trim()).Where(b => !string.IsNullOrEmpty(b)).ToList();
                var resultSets = new List<QueryResultSet>();
                var totalRows = 0;
                var totalAffected = 0;

                var normalizedSortCol = string.IsNullOrWhiteSpace(req.SortColumn) ? null : req.SortColumn.Trim();
                var normalizedSortDir = normalizedSortCol is null
                    ? null
                    : string.Equals(req.SortDirection, "desc", StringComparison.OrdinalIgnoreCase) ? "desc" : "asc";
                var serverPagingRequested =
                    req.PageSize.HasValue || req.Page > 1 || normalizedSortCol is not null;
                var isSingleReadOnlySelect =
                    nonEmptyBatches.Count == 1 && IsSingleReadOnlySelect(nonEmptyBatches[0]);
                var applyServerPaging = serverPagingRequested && isSingleReadOnlySelect;

                var effectivePage = applyServerPaging ? Math.Max(1, req.Page) : 1;
                var effectivePageSize = applyServerPaging
                    ? Math.Clamp(req.PageSize ?? 100, 1, 10_000)
                    : Math.Clamp(req.MaxRows, 1, 50_000);
                var maxRows = effectivePageSize;

                foreach (var trimmedBatch in nonEmptyBatches)
                {
                    var batchStatements = SplitTopLevelStatements(trimmedBatch);
                    var isSingleStatement = batchStatements.Count == 1;
                    var sqlToExecute = applyServerPaging && isSingleStatement
                        ? BuildPagedSortedSql(
                            batchStatements[0],
                            config.Kind,
                            provider,
                            (long)(effectivePage - 1) * effectivePageSize,
                            effectivePageSize + 1,
                            normalizedSortCol,
                            normalizedSortDir)
                        : trimmedBatch;

                    await using var cmd = conn.CreateCommand();
                    cmd.CommandText = sqlToExecute;
                    cmd.CommandTimeout = 60;

                    await using var reader = await cmd.ExecuteReaderAsync(System.Data.CommandBehavior.KeyInfo, linkedCts.Token);
                    do
                    {
                        var columns = ReadColumns(reader);
                        if (columns.Count == 0) continue;

                        var rows = new List<object?[]>();
                        var truncated = false;

                        while (await reader.ReadAsync(linkedCts.Token))
                        {
                            if (rows.Count >= maxRows)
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
                        var editability = _gridEdit.AnalyzeEditability(
                            isSingleStatement ? batchStatements[0] : trimmedBatch,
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
                    while (await reader.NextResultAsync(linkedCts.Token));

                    // Read RecordsAffected once per batch after draining all result sets (avoids double-counting cumulative counts)
                    if (reader.RecordsAffected > 0)
                    {
                        totalAffected += reader.RecordsAffected;
                    }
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

                _appDb.RecordQueryRun(queryId, req.ProjectId, req.ConnectionId, effectiveDb, req.FileId, req.Sql, sw.ElapsedMilliseconds, totalRows, null);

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
                    effectivePage,
                    effectivePageSize,
                    applyServerPaging && primary.Truncated,
                    applyServerPaging ? normalizedSortCol : null,
                    applyServerPaging ? normalizedSortDir : null
                );
            }
        }
        catch (Exception ex)
        {
            sw.Stop();
            _appDb.RecordQueryRun(queryId, req.ProjectId, req.ConnectionId, effectiveDb, req.FileId, req.Sql, sw.ElapsedMilliseconds, 0, ex.Message);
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
                false
            );
        }
        finally
        {
            _activeQueries.TryRemove(queryId, out _);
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

        if (dryRun)
        {
            var provider = _providers.Resolve(config.Kind);
            var stmts = _gridEdit.BuildStatements(provider, req);
            return new GridApplyResponse(false, 0, stmts);
        }

        var (conn, resolvedProvider, tunnel) = await OpenConnectionAsync(project, config, ct, req.Database);
        using (tunnel)
        await using (conn)
        {
            return await _gridEdit.ApplyChangesetAsync(conn, resolvedProvider, req, dryRun: false, ct);
        }
    }

    private static List<ResultColumnInfo> ReadColumns(DbDataReader reader)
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
        catch
        {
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

    public static List<string> SplitTopLevelStatements(string sql)
    {
        var statements = new List<string>();
        var current = new StringBuilder();
        var inSingleQuote = false;
        var inDoubleQuote = false;
        var inBracket = false;
        var inBacktick = false;
        var inLineComment = false;
        var blockCommentDepth = 0;

        for (var i = 0; i < sql.Length; i++)
        {
            var ch = sql[i];
            var next = i + 1 < sql.Length ? sql[i + 1] : '\0';

            if (inLineComment)
            {
                current.Append(ch);
                if (ch == '\n') inLineComment = false;
                continue;
            }

            if (blockCommentDepth > 0)
            {
                current.Append(ch);
                if (ch == '/' && next == '*') { current.Append(next); blockCommentDepth++; i++; }
                else if (ch == '*' && next == '/') { current.Append(next); blockCommentDepth--; i++; }
                continue;
            }

            if (inSingleQuote)
            {
                current.Append(ch);
                if (ch == '\'' && next == '\'') { current.Append(next); i++; }
                else if (ch == '\'') inSingleQuote = false;
                continue;
            }

            if (inDoubleQuote)
            {
                current.Append(ch);
                if (ch == '"' && next == '"') { current.Append(next); i++; }
                else if (ch == '"') inDoubleQuote = false;
                continue;
            }

            if (inBracket)
            {
                current.Append(ch);
                if (ch == ']' && next == ']') { current.Append(next); i++; }
                else if (ch == ']') inBracket = false;
                continue;
            }

            if (inBacktick)
            {
                current.Append(ch);
                if (ch == '`' && next == '`') { current.Append(next); i++; }
                else if (ch == '`') inBacktick = false;
                continue;
            }

            if (ch == '-' && next == '-') { inLineComment = true; current.Append(ch); continue; }
            if (ch == '/' && next == '*') { blockCommentDepth++; current.Append(ch); current.Append(next); i++; continue; }
            if (ch == '\'') { inSingleQuote = true; current.Append(ch); continue; }
            if (ch == '"') { inDoubleQuote = true; current.Append(ch); continue; }
            if (ch == '[') { inBracket = true; current.Append(ch); continue; }
            if (ch == '`') { inBacktick = true; current.Append(ch); continue; }

            if (ch == ';')
            {
                var trimmed = current.ToString().Trim();
                if (!string.IsNullOrEmpty(trimmed) && !IsCommentsOnly(trimmed))
                {
                    statements.Add(trimmed);
                }
                current.Clear();
                continue;
            }

            current.Append(ch);
        }

        var tail = current.ToString().Trim();
        if (!string.IsNullOrEmpty(tail) && !IsCommentsOnly(tail))
        {
            statements.Add(tail);
        }

        return statements;
    }

    public static bool IsSingleReadOnlySelect(string batchSql)
    {
        var statements = SplitTopLevelStatements(batchSql);
        if (statements.Count != 1) return false;

        var stripped = StripCommentsAndLiterals(statements[0]).TrimStart();
        var startsWithSelect = stripped.StartsWith("SELECT", StringComparison.OrdinalIgnoreCase) &&
            (stripped.Length == 6 || !char.IsLetterOrDigit(stripped[6]) && stripped[6] != '_');
        var startsWithCte = stripped.StartsWith("WITH", StringComparison.OrdinalIgnoreCase) &&
            (stripped.Length == 4 || !char.IsLetterOrDigit(stripped[4]) && stripped[4] != '_');

        if (!startsWithSelect && !startsWithCte) return false;

        return !WriteOrDdlKeywordRegex().IsMatch(stripped);
    }

    private sealed record TopLevelSqlToken(string Text, int StartIndex);

    /// <summary>
    /// Rewrites a single read-only SELECT/CTE query to apply server-side ORDER BY and pagination.
    /// Applies clauses directly on simple SELECT queries so ADO.NET KeyInfo preserves base-table
    /// editability metadata; falls back to derived-table wrapping for queries with existing
    /// LIMIT/OFFSET/TOP/FIRST/FETCH or set operations (UNION/INTERSECT/EXCEPT).
    /// </summary>
    public static string BuildPagedSortedSql(
        string sql,
        DatabaseKind kind,
        IDatabaseProvider provider,
        long offset,
        int fetchCount,
        string? sortColumn,
        string? sortDirection)
    {
        var clean = sql.Trim().TrimEnd(';').Trim();
        var tokens = TokenizeTopLevelWords(clean);

        var hasSort = !string.IsNullOrWhiteSpace(sortColumn);
        var dir = string.Equals(sortDirection, "desc", StringComparison.OrdinalIgnoreCase) ? "DESC" : "ASC";
        var quotedSortCol = hasSort ? provider.QuoteIdentifier(sortColumn!) : null;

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

        // Direct rewrite when there is no existing top-level paging clause or set op (preserves KeyInfo editability!)
        if (!hasPagingClause && (!hasSetOp || startsWithWith))
        {
            string baseSql;
            bool hasOrderBy;
            if (hasSort)
            {
                var withoutOrder = lastOrderByIndex >= 0 ? clean[..lastOrderByIndex].TrimEnd() : clean;
                baseSql = $"{withoutOrder} ORDER BY {quotedSortCol} {dir}";
                hasOrderBy = true;
            }
            else
            {
                baseSql = clean;
                hasOrderBy = lastOrderByIndex >= 0;
            }

            return AppendDialectPaging(baseSql, kind, offset, fetchCount, hasOrderBy);
        }

        // SQL Server does not permit a WITH CTE inside a derived table subquery
        if (startsWithWith && kind == DatabaseKind.SqlServer)
        {
            return clean;
        }

        // Complex query (already has LIMIT/TOP/FIRST/OFFSET/FETCH or non-CTE UNION) -> wrap as derived table
        // Strip top-level ORDER BY inside derived table on SQL Server if no TOP/OFFSET/FETCH is present
        var innerSql = clean;
        if (kind == DatabaseKind.SqlServer && !hasPagingClause && lastOrderByIndex >= 0)
        {
            innerSql = clean[..lastOrderByIndex].TrimEnd();
        }

        var wrapped = $"SELECT * FROM ({innerSql}) _dbexp_page";
        if (hasSort)
        {
            wrapped = $"{wrapped} ORDER BY {quotedSortCol} {dir}";
            return AppendDialectPaging(wrapped, kind, offset, fetchCount, hasOrderBy: true);
        }

        return AppendDialectPaging(wrapped, kind, offset, fetchCount, hasOrderBy: false);
    }

    private static string AppendDialectPaging(string sql, DatabaseKind kind, long offset, int fetchCount, bool hasOrderBy)
    {
        return kind switch
        {
            DatabaseKind.SqlServer => hasOrderBy
                ? $"{sql} OFFSET {offset} ROWS FETCH NEXT {fetchCount} ROWS ONLY"
                : $"{sql} ORDER BY (SELECT NULL) OFFSET {offset} ROWS FETCH NEXT {fetchCount} ROWS ONLY",
            DatabaseKind.Firebird => $"{sql} ROWS {offset + 1} TO {offset + fetchCount}",
            _ => $"{sql} LIMIT {fetchCount} OFFSET {offset}"
        };
    }

    private static List<TopLevelSqlToken> TokenizeTopLevelWords(string sql)
    {
        var tokens = new List<TopLevelSqlToken>();
        var depth = 0;
        var inSingle = false;
        var inDouble = false;
        var inBacktick = false;
        var inBracket = false;
        var inLineComment = false;
        var blockDepth = 0;

        for (var i = 0; i < sql.Length; i++)
        {
            var ch = sql[i];
            var next = i + 1 < sql.Length ? sql[i + 1] : '\0';

            if (inLineComment) { if (ch == '\n') inLineComment = false; continue; }
            if (blockDepth > 0)
            {
                if (ch == '/' && next == '*') { blockDepth++; i++; }
                else if (ch == '*' && next == '/') { blockDepth--; i++; }
                continue;
            }
            if (inSingle) { if (ch == '\'' && next == '\'') { i++; } else if (ch == '\'') inSingle = false; continue; }
            if (inDouble) { if (ch == '"' && next == '"') { i++; } else if (ch == '"') inDouble = false; continue; }
            if (inBacktick) { if (ch == '`' && next == '`') { i++; } else if (ch == '`') inBacktick = false; continue; }
            if (inBracket) { if (ch == ']' && next == ']') { i++; } else if (ch == ']') inBracket = false; continue; }

            if (ch == '-' && next == '-') { inLineComment = true; i++; continue; }
            if (ch == '/' && next == '*') { blockDepth++; i++; continue; }
            if (ch == '\'') { inSingle = true; continue; }
            if (ch == '"') { inDouble = true; continue; }
            if (ch == '`') { inBacktick = true; continue; }
            if (ch == '[') { inBracket = true; continue; }

            if (ch == '(') { depth++; continue; }
            if (ch == ')') { depth = Math.Max(0, depth - 1); continue; }

            if (depth == 0 && (char.IsLetter(ch) || ch == '_'))
            {
                var start = i;
                while (i + 1 < sql.Length && (char.IsLetterOrDigit(sql[i + 1]) || sql[i + 1] == '_'))
                {
                    i++;
                }
                tokens.Add(new TopLevelSqlToken(sql[start..(i + 1)], start));
            }
        }

        return tokens;
    }

    private static bool IsCommentsOnly(string sql)
    {
        var withoutBlock = BlockCommentRegex().Replace(sql, " ");
        var withoutLine = LineCommentRegex().Replace(withoutBlock, " ");
        return string.IsNullOrWhiteSpace(withoutLine);
    }

    private static string StripCommentsAndLiterals(string sql)
    {
        var sb = new StringBuilder(sql.Length);
        var inSingle = false;
        var inLine = false;
        var blockDepth = 0;

        for (var i = 0; i < sql.Length; i++)
        {
            var ch = sql[i];
            var next = i + 1 < sql.Length ? sql[i + 1] : '\0';

            if (inLine) { if (ch == '\n') { inLine = false; sb.Append(' '); } continue; }
            if (blockDepth > 0)
            {
                if (ch == '/' && next == '*') { blockDepth++; i++; }
                else if (ch == '*' && next == '/') { blockDepth--; i++; sb.Append(' '); }
                continue;
            }
            if (inSingle)
            {
                if (ch == '\'' && next == '\'') { i++; continue; }
                if (ch == '\'') { inSingle = false; sb.Append(' '); }
                continue;
            }

            if (ch == '-' && next == '-') { inLine = true; i++; continue; }
            if (ch == '/' && next == '*') { blockDepth++; i++; continue; }
            if (ch == '\'') { inSingle = true; continue; }
            sb.Append(ch);
        }

        return sb.ToString();
    }

    [GeneratedRegex(@"/\*[\s\S]*?\*/")]
    private static partial Regex BlockCommentRegex();

    [GeneratedRegex(@"--[^\r\n]*")]
    private static partial Regex LineCommentRegex();

    [GeneratedRegex(@"\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|EXEC|EXECUTE|CALL|INTO)\b", RegexOptions.IgnoreCase)]
    private static partial Regex WriteOrDdlKeywordRegex();
}
