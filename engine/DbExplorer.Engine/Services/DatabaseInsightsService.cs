
using System.Data.Common;
using System.Text.Json;
using System.Xml.Linq;
using DbExplorer.Engine.Models;
using FirebirdSql.Data.FirebirdClient;
using Microsoft.Data.SqlClient;

namespace DbExplorer.Engine.Services;

public sealed record QueryPlanRequest(string? Database, string Sql);
public sealed record PlanNode(string Operation, string? Detail, double? EstimatedRows, double? Cost, List<PlanNode> Children);
public sealed record QueryPlanResponse(List<PlanNode> Roots, string Raw);
public sealed record MonitoredSession(string Id, string? User, string? Database, string State, double? Seconds,
    int? OpenTransactions, string? Wait, string? BlockedBy, string? Sql);
public sealed record SessionMonitorResponse(List<MonitoredSession> Sessions, string Scope, string? Note = null);

public sealed class DatabaseInsightsService(ProjectService projects, QueryExecutionService queries, DatabaseSessionManager sessions)
{
    public async Task<QueryPlanResponse> ExplainAsync(string projectId, string connectionId, QueryPlanRequest request, CancellationToken ct)
    {
        var (project, config) = Resolve(projectId, connectionId);
        try { ConnectionSafeguards.ValidateReadOnlySql(request.Sql, config.Kind); }
        catch (ReadOnlyConnectionException) { throw new ArgumentException("Choose a single SELECT statement to explain."); }
        var batchSql = config.Kind == DatabaseKind.SqlServer
            ? QueryExecutionService.SplitSqlServerGoBatches(request.Sql).FirstOrDefault(b => !string.IsNullOrWhiteSpace(b)) ?? request.Sql
            : request.Sql;
        var statements = QueryExecutionService.SplitTopLevelStatements(batchSql, config.Kind);
        if (statements.Count != 1) throw new ArgumentException("Choose a single SELECT statement to explain.");
        var (connection, _, tunnel) = await queries.OpenConnectionAsync(project, config, ct, request.Database);
        using (tunnel)
        await using (connection)
        await using (var command = connection.CreateCommand())
        {
            command.CommandTimeout = 20;
            var sql = statements[0].Trim().TrimEnd(';');
            switch (config.Kind)
            {
                case DatabaseKind.Sqlite:
                    command.CommandText = "EXPLAIN QUERY PLAN " + sql;
                    return await ExplainSqlite(command, ct);
                case DatabaseKind.SqlServer:
                    return await ExplainSqlServer(command, (SqlConnection)connection, sql, ct);
                case DatabaseKind.Postgres:
                    command.CommandText = "EXPLAIN (FORMAT JSON) " + sql;
                    return ParsePostgres(AsText(await command.ExecuteScalarAsync(ct)) ?? "");
                case DatabaseKind.MySql:
                    command.CommandText = "EXPLAIN FORMAT=JSON " + sql;
                    return ParseMySql(AsText(await command.ExecuteScalarAsync(ct)) ?? "");
                case DatabaseKind.Firebird:
                    return await ExplainFirebird((FbCommand)command, sql, ct);
                default:
                    throw new NotSupportedException("Execution plans are unavailable for this provider.");
            }
        }
    }

    private static async Task<QueryPlanResponse> ExplainSqlite(DbCommand command, CancellationToken ct)
    {
        var rows = new List<(int Id, int Parent, string Label)>();
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (rows.Count < 500 && await reader.ReadAsync(ct))
            rows.Add((reader.GetInt32(0), reader.GetInt32(1), reader.GetString(3)));
        var ids = rows.Select(r => r.Id).ToHashSet();
        var children = rows.ToLookup(r => r.Parent);
        PlanNode Node((int Id, int Parent, string Label) row, int depth) =>
            new(row.Label, null, null, null, depth >= 25 ? [] : children[row.Id]
                .Where(r => r.Id != row.Id).Select(r => Node(r, depth + 1)).ToList());
        return new(rows.Where(r => r.Id == r.Parent || !ids.Contains(r.Parent)).Select(r => Node(r, 0)).ToList(),
            string.Join("\n", rows.Select(r => $"{r.Id} ← {r.Parent}  {r.Label}")));
    }

    private static async Task<QueryPlanResponse> ExplainSqlServer(DbCommand command, SqlConnection connection, string sql, CancellationToken ct)
    {
        string xml;
        try
        {
            command.CommandText = "SET SHOWPLAN_XML ON;";
            await command.ExecuteNonQueryAsync(ct);
            command.CommandText = sql;
            xml = AsText(await command.ExecuteScalarAsync(ct)) ?? throw new InvalidOperationException("SQL Server returned no estimated plan.");
        }
        finally
        {
            try
            {
                command.CommandText = "SET SHOWPLAN_XML OFF;";
                await command.ExecuteNonQueryAsync(CancellationToken.None);
            }
            catch (Exception)
            {
                // A pooled connection must never retain SHOWPLAN mode, and cleanup failures must not mask the primary error.
                SqlConnection.ClearPool(connection);
            }
        }

        var doc = XDocument.Parse(xml);
        var ns = doc.Root?.Name.Namespace ?? XNamespace.None;
        PlanNode Node(XElement op) => new((string?)op.Attribute("PhysicalOp") ?? "Operator",
            (string?)op.Attribute("LogicalOp"), (double?)op.Attribute("EstimateRows"),
            (double?)op.Attribute("EstimatedTotalSubtreeCost"),
            op.Elements().SelectMany(e => e.Elements(ns + "RelOp")).Select(Node).ToList());
        var roots = doc.Descendants(ns + "QueryPlan").SelectMany(p => p.Elements(ns + "RelOp")).Select(Node).ToList();
        return new(roots, xml);
    }

    private static QueryPlanResponse ParsePostgres(string json)
    {
        using var doc = JsonDocument.Parse(json);
        PlanNode Node(JsonElement op)
        {
            var detail = string.Join(" · ", new[] { Str(op, "Relation Name"), Str(op, "Index Name"), Str(op, "Filter") }.OfType<string>());
            var children = op.TryGetProperty("Plans", out var plans) ? plans.EnumerateArray().Select(Node).ToList() : [];
            return new(Str(op, "Node Type") ?? "Operator", detail, Number(op, "Plan Rows"), Number(op, "Total Cost"), children);
        }
        return new(doc.RootElement.EnumerateArray().Select(root => Node(root.GetProperty("Plan"))).ToList(), json);
    }

    private static QueryPlanResponse ParseMySql(string json)
    {
        using var doc = JsonDocument.Parse(json, new JsonDocumentOptions { MaxDepth = 80 });
        PlanNode Node(string name, JsonElement op, int depth)
        {
            List<PlanNode> children = [];
            if (depth < 24)
            {
                foreach (var child in op.EnumerateObject().Where(p => p.Name is not ("cost_info" or "used_columns")))
                {
                    if (child.Value.ValueKind == JsonValueKind.Object) children.Add(Node(child.Name, child.Value, depth + 1));
                    if (child.Value.ValueKind == JsonValueKind.Array)
                        children.AddRange(child.Value.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.Object).Select(x => Node(child.Name, x, depth + 1)));
                }
            }
            var access = Str(op, "access_type");
            var title = access is null ? name.Replace('_', ' ') : $"Table access · {access}";
            return new(title, string.Join(" · ", new[] { Str(op, "table_name"), Str(op, "key"), Str(op, "attached_condition") }.OfType<string>()),
                Number(op, "rows_examined_per_scan") ?? Number(op, "rows"),
                op.TryGetProperty("cost_info", out var cost) ? Number(cost, "query_cost") ?? Number(cost, "prefix_cost") : null, children);
        }
        var formatted = JsonSerializer.Serialize(doc.RootElement, new JsonSerializerOptions { WriteIndented = true });
        return new([Node("Query", doc.RootElement, 0)], formatted);
    }

    private static async Task<QueryPlanResponse> ExplainFirebird(FbCommand command, string sql, CancellationToken ct)
    {
        command.CommandText = sql;
        await command.PrepareAsync(ct);
        string plan;
        try { plan = await command.GetCommandExplainedPlanAsync(ct); }
        catch (Exception e) when (e is FbException or NotSupportedException)
        { plan = await command.GetCommandPlanAsync(ct); }
        if (string.IsNullOrWhiteSpace(plan)) plan = await command.GetCommandPlanAsync(ct);
        var nodes = plan.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(line =>
            new PlanNode(line.Trim(), null, null, null, [])).ToList();
        return new(nodes, plan);
    }

    public async Task<SessionMonitorResponse> MonitorAsync(string projectId, string connectionId, string? database, CancellationToken ct)
    {
        var (project, config) = Resolve(projectId, connectionId);
        if (config.Kind == DatabaseKind.Sqlite)
            return new(sessions.MonitorLocal(projectId, connectionId), "DB Explorer sessions",
                "SQLite exposes file-level locking. This snapshot shows connections opened by DB Explorer.");

        var (connection, _, tunnel) = await queries.OpenConnectionAsync(project, config, ct, database);
        using (tunnel)
        await using (connection)
        {
            if (config.Kind == DatabaseKind.MySql) return await MonitorMySql(connection, ct);
            await using var command = connection.CreateCommand();
            command.CommandTimeout = 10;
            command.CommandText = config.Kind switch
            {
                DatabaseKind.SqlServer => """
                    SELECT TOP (250) s.session_id, s.login_name, DB_NAME(COALESCE(r.database_id, s.database_id)),
                           COALESCE(r.status, s.status), CASE WHEN r.start_time IS NULL THEN NULL ELSE DATEDIFF(second, r.start_time, GETDATE()) END,
                           s.open_transaction_count, COALESCE(r.wait_type, ''), NULLIF(r.blocking_session_id, 0), LEFT(t.text, 3000)
                    FROM sys.dm_exec_sessions s LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
                    OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
                    WHERE s.is_user_process = 1 AND s.session_id <> @@SPID
                    ORDER BY CASE WHEN ISNULL(r.blocking_session_id, 0) <> 0 THEN 0 ELSE 1 END, r.start_time, s.session_id;
                    """,
                DatabaseKind.Postgres => """
                    SELECT pid, usename, datname, state,
                           CASE WHEN state = 'active' THEN EXTRACT(EPOCH FROM (clock_timestamp() - query_start)) END,
                           CASE WHEN xact_start IS NULL THEN 0 ELSE 1 END, concat_ws(': ', wait_event_type, wait_event),
                           nullif(array_to_string(pg_blocking_pids(pid), ', '), ''), left(query, 3000)
                    FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
                    ORDER BY cardinality(pg_blocking_pids(pid)) DESC, query_start LIMIT 250;
                    """,
                DatabaseKind.Firebird => """
                    SELECT FIRST 250 a.MON$ATTACHMENT_ID, TRIM(a.MON$USER), a.MON$ATTACHMENT_NAME,
                           CASE WHEN a.MON$STATE = 1 THEN 'active' ELSE 'idle' END,
                           CASE WHEN s.MON$TIMESTAMP IS NULL THEN NULL ELSE DATEDIFF(SECOND FROM s.MON$TIMESTAMP TO CURRENT_TIMESTAMP) END,
                           (SELECT COUNT(*) FROM MON$TRANSACTIONS t WHERE t.MON$ATTACHMENT_ID = a.MON$ATTACHMENT_ID),
                           CAST(NULL AS VARCHAR(32)), CAST(NULL AS VARCHAR(32)), SUBSTRING(s.MON$SQL_TEXT FROM 1 FOR 3000)
                    FROM MON$ATTACHMENTS a
                    LEFT JOIN MON$STATEMENTS s ON a.MON$ATTACHMENT_ID = s.MON$ATTACHMENT_ID AND s.MON$STATE = 1
                    WHERE a.MON$ATTACHMENT_ID <> CURRENT_CONNECTION
                    ORDER BY s.MON$TIMESTAMP, a.MON$ATTACHMENT_ID;
                    """,
                _ => throw new NotSupportedException("Session monitoring is unavailable for this provider.")
            };
            var rows = new List<MonitoredSession>();
            await using var reader = await command.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                rows.Add(new(Text(reader, 0)!, Text(reader, 1), Text(reader, 2), Text(reader, 3) ?? "unknown",
                    reader.IsDBNull(4) ? null : Convert.ToDouble(reader.GetValue(4)),
                    reader.IsDBNull(5) ? null : Convert.ToInt32(reader.GetValue(5)),
                    Text(reader, 6), Text(reader, 7), Text(reader, 8)));
            }
            var note = config.Kind == DatabaseKind.Firebird
                ? "Firebird monitoring tables provide attachment, statement, and transaction activity. Visibility depends on the database account."
                : "Visibility depends on the database account's monitoring permissions.";
            return new(rows, config.Kind == DatabaseKind.SqlServer ? "Server sessions" : "Database sessions", note);
        }
    }

    private static async Task<SessionMonitorResponse> MonitorMySql(DbConnection connection, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 10;
        command.CommandText = "SELECT CONNECTION_ID();";
        var own = AsText(await command.ExecuteScalarAsync(ct));
        command.CommandText = "SHOW FULL PROCESSLIST;";
        var rows = new List<MonitoredSession>();
        await using (var reader = await command.ExecuteReaderAsync(ct))
        {
            while (rows.Count < 250 && await reader.ReadAsync(ct))
            {
                if (Text(reader, 0) == own) continue;
                var action = Text(reader, 4) ?? "unknown";
                rows.Add(new(Text(reader, 0)!, Text(reader, 1), Text(reader, 3), action,
                    reader.IsDBNull(5) ? null : Convert.ToDouble(reader.GetValue(5)), null, Text(reader, 6), null,
                    ShortSql(Text(reader, 7))));
            }
        }
        var transactions = new HashSet<string>(StringComparer.Ordinal);
        var transactionInfo = false;
        var blockers = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        var note = "Visibility depends on the database account's monitoring permissions.";
        try
        {
            command.CommandText = "SELECT trx_mysql_thread_id FROM information_schema.innodb_trx;";
            await using var reader = await command.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
                if (Text(reader, 0) is { } id) transactions.Add(id);
            transactionInfo = true;
        }
        catch (DbException)
        {
            note += " Open transaction details require access to InnoDB metadata.";
        }

        var lockQueries = new[]
        {
            """
                SELECT req.PROCESSLIST_ID, blk.PROCESSLIST_ID FROM performance_schema.data_lock_waits w
                JOIN performance_schema.threads req ON req.THREAD_ID = w.REQUESTING_THREAD_ID
                JOIN performance_schema.threads blk ON blk.THREAD_ID = w.BLOCKING_THREAD_ID;
                """,
            """
                SELECT req.trx_mysql_thread_id, blk.trx_mysql_thread_id FROM information_schema.innodb_lock_waits w
                JOIN information_schema.innodb_trx req ON req.trx_id = w.requesting_trx_id
                JOIN information_schema.innodb_trx blk ON blk.trx_id = w.blocking_trx_id;
                """
        };
        var lockInfo = false;
        foreach (var sql in lockQueries)
        {
            try
            {
                command.CommandText = sql;
                await using var reader = await command.ExecuteReaderAsync(ct);
                while (await reader.ReadAsync(ct))
                {
                    if (Text(reader, 0) is not { } id || Text(reader, 1) is not { } blocker) continue;
                    if (!blockers.TryGetValue(id, out var found)) blockers[id] = found = new(StringComparer.Ordinal);
                    found.Add(blocker);
                }
                lockInfo = true;
                break;
            }
            catch (DbException) { }
        }
        if (!lockInfo) note += " Lock wait details require access to the server's lock monitoring views.";
        return new(rows.Select(row => row with
        {
            OpenTransactions = transactionInfo ? (transactions.Contains(row.Id) ? 1 : 0) : null,
            BlockedBy = blockers.TryGetValue(row.Id, out var ids) ? string.Join(", ", ids.Order()) : null
        }).OrderByDescending(r => r.BlockedBy is not null).ThenByDescending(r => r.Seconds).ToList(), "Server sessions", note);
    }

    internal static string? ShortSql(string? sql) => sql is { Length: > 3000 } ? sql[..3000] : sql;

    private static string? AsText(object? value) => value is null or DBNull ? null : Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture);
    private static string? Text(DbDataReader reader, int index) => AsText(reader.GetValue(index));
    private static string? Str(JsonElement element, string key) => element.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String
        ? value.GetString() : null;
    private static double? Number(JsonElement element, string key)
    {
        if (!element.TryGetProperty(key, out var value)) return null;
        if (value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number)) return number;
        return value.ValueKind == JsonValueKind.String &&
            double.TryParse(value.GetString(), System.Globalization.CultureInfo.InvariantCulture, out number) ? number : null;
    }

    private (ProjectManifest Project, ConnectionConfig Config) Resolve(string projectId, string connectionId)
    {
        var project = projects.GetProject(projectId);
        return (project, project.Connections.FirstOrDefault(c => c.Id == connectionId)
            ?? throw new KeyNotFoundException("The selected connection no longer exists."));
    }
}
