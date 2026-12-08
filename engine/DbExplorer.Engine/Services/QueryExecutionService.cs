using System.Collections.Concurrent;
using System.Data.Common;
using System.Diagnostics;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;

namespace DbExplorer.Engine.Services;

public sealed class QueryExecutionService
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

    public async Task<(DbConnection Connection, IDatabaseProvider Provider, TunnelLease? Tunnel)> OpenConnectionAsync(
        ProjectManifest project,
        ConnectionConfig config,
        CancellationToken ct,
        string? databaseOverride = null)
    {
        var provider = _providers.Resolve(config.Kind);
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

        var sw = Stopwatch.StartNew();
        try
        {
            var (conn, _, tunnel) = await OpenConnectionAsync(project, config, ct);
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

        // Auto-snapshot SQL file on execution so the user can always revert to any executed query!
        if (!string.IsNullOrWhiteSpace(req.FileId))
        {
            _appDb.RecordFileSnapshot(req.ProjectId, req.FileId, req.Sql, "execute");
        }

        var queryId = string.IsNullOrWhiteSpace(req.QueryId) ? $"q_{Guid.NewGuid():N}" : req.QueryId;
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(httpCt);
        _activeQueries[queryId] = linkedCts;
        var sw = Stopwatch.StartNew();

        try
        {
            var effectiveDb = ResolveEffectiveDatabase(config, req.Database);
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

                var resultSets = new List<QueryResultSet>();
                var totalRows = 0;
                var totalAffected = 0;
                var maxRows = Math.Clamp(req.MaxRows, 1, 50_000);

                foreach (var batch in batches)
                {
                    var trimmedBatch = batch.Trim();
                    if (string.IsNullOrEmpty(trimmedBatch)) continue;

                    await using var cmd = conn.CreateCommand();
                    cmd.CommandText = trimmedBatch;
                    cmd.CommandTimeout = 60;

                    await using var reader = await cmd.ExecuteReaderAsync(System.Data.CommandBehavior.KeyInfo, linkedCts.Token);
                    do
                    {
                        var columns = ReadColumns(reader);
                        var rows = new List<object?[]>();
                        var truncated = false;

                        if (columns.Count > 0)
                        {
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
                            var editability = _gridEdit.AnalyzeEditability(trimmedBatch, columns, cachedSchema, config.Kind);
                            resultSets.Add(new QueryResultSet(
                                idx,
                                $"Result {idx + 1}",
                                columns,
                                rows,
                                reader.RecordsAffected,
                                truncated,
                                editability
                            ));
                            totalRows += rows.Count;
                        }

                        if (reader.RecordsAffected > 0)
                        {
                            totalAffected += reader.RecordsAffected;
                        }
                    }
                    while (await reader.NextResultAsync(linkedCts.Token));
                }

                sw.Stop();
                var primary = resultSets.FirstOrDefault() ?? new QueryResultSet(
                    0,
                    "Result 1",
                    [],
                    [],
                    totalAffected,
                    false,
                    new EditabilityReport(false, "Statement executed with no result set.", null, null, [], [])
                );

                _appDb.RecordQueryRun(queryId, req.ProjectId, req.ConnectionId, req.FileId, req.Sql, sw.ElapsedMilliseconds, totalRows, null);

                return new ExecuteQueryResponse(
                    queryId,
                    primary.Columns,
                    primary.Rows,
                    totalAffected > 0 ? totalAffected : primary.RowsAffected,
                    sw.ElapsedMilliseconds,
                    primary.Truncated,
                    primary.Editability,
                    null,
                    resultSets
                );
            }
        }
        catch (Exception ex)
        {
            sw.Stop();
            _appDb.RecordQueryRun(queryId, req.ProjectId, req.ConnectionId, req.FileId, req.Sql, sw.ElapsedMilliseconds, 0, ex.Message);
            return new ExecuteQueryResponse(
                queryId,
                [],
                [],
                0,
                sw.ElapsedMilliseconds,
                false,
                new EditabilityReport(false, ex.Message, null, null, [], []),
                ex.Message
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

    public static List<string> SplitSqlServerGoBatches(string sql)
    {
        var batches = new List<string>();
        var current = new System.Text.StringBuilder();
        using var reader = new StringReader(sql);
        string? line;
        var inBlockComment = false;

        while ((line = reader.ReadLine()) is not null)
        {
            var trimmed = line.Trim();
            if (!inBlockComment && trimmed.Equals("GO", StringComparison.OrdinalIgnoreCase))
            {
                if (current.Length > 0)
                {
                    batches.Add(current.ToString());
                    current.Clear();
                }
                continue;
            }

            if (line.Contains("/*")) inBlockComment = true;
            if (line.Contains("*/")) inBlockComment = false;
            current.AppendLine(line);
        }

        if (current.Length > 0)
        {
            batches.Add(current.ToString());
        }

        return batches.Count > 0 ? batches : [sql];
    }
}
