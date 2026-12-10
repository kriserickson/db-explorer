using System.Collections.Concurrent;
using System.Data;
using System.Data.Common;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using Microsoft.Data.Sqlite;
using Npgsql;

namespace DbExplorer.Engine.Services;

public sealed class DatabaseSession : IAsyncDisposable
{
    public required string SessionId { get; init; }
    public required string ProjectId { get; init; }
    public required string ConnectionId { get; init; }
    public required DatabaseKind Kind { get; init; }
    public required DbConnection Connection { get; init; }
    public required IDatabaseProvider Provider { get; init; }
    public TunnelLease? Tunnel { get; init; }
    public string? RequestedDatabase { get; set; }
    public string? CurrentDatabase { get; set; }
    public string? ServerVersion { get; set; }
    public DbTransaction? ManagedTransaction { get; set; }
    public bool InTransaction { get; set; }
    public bool TransactionAborted { get; set; }
    public bool AutoCommit { get; set; } = true;
    public int TransactionDepth { get; set; }
    public bool TrackedInTransaction { get; set; }
    public sealed record RunningQuery(DateTimeOffset StartedAt, string Sql);
    public RunningQuery? CurrentQuery { get; set; }
    public DateTimeOffset LastUsedAt { get; set; } = DateTimeOffset.UtcNow;

    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly CancellationTokenSource _closingCts = new();
    private int _closing;
    private int _disposed;

    public bool IsClosing => Volatile.Read(ref _closing) != 0;
    public CancellationToken ClosingToken => _closingCts.Token;

    public async Task<bool> TryEnterAsync(CancellationToken ct)
    {
        if (IsClosing) return false;
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, _closingCts.Token);
        try
        {
            await _gate.WaitAsync(linked.Token);
        }
        catch (OperationCanceledException) when (IsClosing && !ct.IsCancellationRequested)
        {
            return false;
        }
        catch (ObjectDisposedException)
        {
            return false;
        }

        if (IsClosing)
        {
            try { _gate.Release(); } catch (ObjectDisposedException) { }
            return false;
        }

        return true;
    }

    public void Exit()
    {
        try { _gate.Release(); } catch (ObjectDisposedException) { }
    }

    public SessionStatus ToStatus() => new(
        SessionId,
        ProjectId,
        ConnectionId,
        Kind,
        CurrentDatabase ?? RequestedDatabase,
        Connection.State == ConnectionState.Open && !IsClosing && Volatile.Read(ref _disposed) == 0,
        InTransaction,
        TransactionAborted,
        AutoCommit,
        TransactionDepth,
        ServerVersion
    );

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _closing, 1) != 0) return;

        // Cancel any in-flight command bound to this session so it unwinds promptly
        try { _closingCts.Cancel(); } catch { }

        // Drain any active command holding the session gate before disposing the connection and gate
        var acquired = false;
        try
        {
            await _gate.WaitAsync();
            acquired = true;
        }
        catch (ObjectDisposedException)
        {
            return;
        }

        try
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;

            if (ManagedTransaction is not null)
            {
                try { await ManagedTransaction.RollbackAsync(); } catch { }
                try { await ManagedTransaction.DisposeAsync(); } catch { }
                ManagedTransaction = null;
            }

            try { await Connection.DisposeAsync(); } catch { }
            if (Connection is SqliteConnection sqliteConn)
            {
                // Microsoft.Data.Sqlite pools native handles without dropping TEMP tables on close;
                // clearing the pool guarantees Reset/Close actually drops session-local TEMP objects.
                try { SqliteConnection.ClearPool(sqliteConn); } catch { }
            }
            try { Tunnel?.Dispose(); } catch { }
        }
        finally
        {
            if (acquired)
            {
                try { _gate.Release(); } catch { }
            }
            try { _closingCts.Dispose(); } catch { }
            try { _gate.Dispose(); } catch { }
        }
    }
}

public sealed class DatabaseSessionManager : IAsyncDisposable, IDisposable
{
    private readonly ConcurrentDictionary<string, DatabaseSession> _sessions = new();
    private readonly SemaphoreSlim _registryGate = new(1, 1);

    public async Task CloseConnectionSessionsAsync(string projectId, string connectionId)
    {
        foreach (var (sessionId, session) in _sessions)
        {
            if (session.ProjectId == projectId && session.ConnectionId == connectionId)
                await CloseSessionAsync(sessionId);
        }
    }

    internal List<MonitoredSession> MonitorLocal(string projectId, string connectionId)
        => _sessions.Values.Where(s => !s.IsClosing && s.ProjectId == projectId && s.ConnectionId == connectionId)
            .Select(s =>
            {
                var query = s.CurrentQuery;
                var state = query is not null ? "active" : s.InTransaction ? "idle in transaction" : "idle";
                return new MonitoredSession(s.SessionId, null, s.CurrentDatabase ?? s.RequestedDatabase, state,
                    query is null ? null : (DateTimeOffset.UtcNow - query.StartedAt).TotalSeconds,
                    s.TransactionDepth, null, null, query?.Sql);
            }).OrderByDescending(s => s.Seconds).ThenBy(s => s.Id, StringComparer.Ordinal).ToList();

    public SessionStatus? TryGetStatus(string sessionId)
    {
        if (_sessions.TryGetValue(sessionId, out var session) && !session.IsClosing)
        {
            return session.ToStatus();
        }
        return null;
    }

    public DatabaseSession? TryGetOpenSession(
        string sessionId,
        string projectId,
        string connectionId,
        string? databaseOverride,
        ConnectionConfig config)
    {
        if (!_sessions.TryGetValue(sessionId, out var session) || session.IsClosing) return null;
        if (session.Connection.State != ConnectionState.Open) return null;
        if (session.ProjectId != projectId || session.ConnectionId != connectionId || session.Kind != config.Kind)
            return null;

        var effectiveDb = QueryExecutionService.ResolveEffectiveDatabase(config, databaseOverride);
        var dbMatches =
            string.IsNullOrWhiteSpace(databaseOverride) ||
            string.Equals(session.RequestedDatabase, effectiveDb, StringComparison.OrdinalIgnoreCase) ||
            string.Equals(session.CurrentDatabase, effectiveDb, StringComparison.OrdinalIgnoreCase);

        return dbMatches ? session : null;
    }

    public async Task<DatabaseSession> GetOrOpenAsync(
        string sessionId,
        ProjectManifest project,
        ConnectionConfig config,
        string? databaseOverride,
        Func<ProjectManifest, ConnectionConfig, CancellationToken, string?, Task<(DbConnection Connection, IDatabaseProvider Provider, TunnelLease? Tunnel)>> opener,
        CancellationToken ct)
    {
        var effectiveDb = QueryExecutionService.ResolveEffectiveDatabase(config, databaseOverride);

        if (_sessions.TryGetValue(sessionId, out var existing) && !existing.IsClosing)
        {
            var sameTarget =
                existing.ProjectId == project.Id &&
                existing.ConnectionId == config.Id &&
                existing.Kind == config.Kind &&
                (string.IsNullOrWhiteSpace(databaseOverride) ||
                 string.Equals(existing.RequestedDatabase, effectiveDb, StringComparison.OrdinalIgnoreCase) ||
                 string.Equals(existing.CurrentDatabase, effectiveDb, StringComparison.OrdinalIgnoreCase));

            if (sameTarget && existing.Connection.State == ConnectionState.Open)
            {
                existing.LastUsedAt = DateTimeOffset.UtcNow;
                return existing;
            }
        }

        DatabaseSession? staleToDispose = null;
        await _registryGate.WaitAsync(ct);
        try
        {
            if (_sessions.TryGetValue(sessionId, out existing) && !existing.IsClosing)
            {
                var sameTarget =
                    existing.ProjectId == project.Id &&
                    existing.ConnectionId == config.Id &&
                    existing.Kind == config.Kind &&
                    (string.IsNullOrWhiteSpace(databaseOverride) ||
                     string.Equals(existing.RequestedDatabase, effectiveDb, StringComparison.OrdinalIgnoreCase) ||
                     string.Equals(existing.CurrentDatabase, effectiveDb, StringComparison.OrdinalIgnoreCase));

                if (sameTarget && existing.Connection.State == ConnectionState.Open)
                {
                    existing.LastUsedAt = DateTimeOffset.UtcNow;
                    return existing;
                }
            }

            if (_sessions.TryRemove(sessionId, out var stale))
            {
                staleToDispose = stale;
            }
        }
        finally
        {
            _registryGate.Release();
        }

        if (staleToDispose is not null)
        {
            await staleToDispose.DisposeAsync();
        }

        await _registryGate.WaitAsync(ct);
        try
        {
            if (_sessions.TryGetValue(sessionId, out existing) && !existing.IsClosing &&
                existing.ProjectId == project.Id &&
                existing.ConnectionId == config.Id &&
                existing.Kind == config.Kind &&
                existing.Connection.State == ConnectionState.Open &&
                (string.IsNullOrWhiteSpace(databaseOverride) ||
                 string.Equals(existing.RequestedDatabase, effectiveDb, StringComparison.OrdinalIgnoreCase) ||
                 string.Equals(existing.CurrentDatabase, effectiveDb, StringComparison.OrdinalIgnoreCase)))
            {
                existing.LastUsedAt = DateTimeOffset.UtcNow;
                return existing;
            }

            var (conn, provider, tunnel) = await opener(project, config, ct, databaseOverride);
            string? serverVersion = null;
            try { serverVersion = conn.ServerVersion; } catch { }

            var session = new DatabaseSession
            {
                SessionId = sessionId,
                ProjectId = project.Id,
                ConnectionId = config.Id,
                Kind = config.Kind,
                Connection = conn,
                Provider = provider,
                Tunnel = tunnel,
                RequestedDatabase = effectiveDb,
                CurrentDatabase = string.IsNullOrWhiteSpace(conn.Database) ? effectiveDb : conn.Database,
                ServerVersion = serverVersion,
                AutoCommit = true,
                LastUsedAt = DateTimeOffset.UtcNow
            };

            _sessions[sessionId] = session;
            return session;
        }
        finally
        {
            _registryGate.Release();
        }
    }

    public async Task<bool> CloseSessionAsync(string sessionId)
    {
        DatabaseSession? removed;
        await _registryGate.WaitAsync();
        try
        {
            _sessions.TryRemove(sessionId, out removed);
        }
        finally
        {
            _registryGate.Release();
        }

        if (removed is not null)
        {
            await removed.DisposeAsync();
            return true;
        }
        return false;
    }

    public async Task InvalidateBrokenSessionAsync(DatabaseSession session)
    {
        if (session.IsClosing || session.Connection.State == ConnectionState.Open) return;

        DatabaseSession? removed = null;
        await _registryGate.WaitAsync();
        try
        {
            if (_sessions.TryGetValue(session.SessionId, out var current) && ReferenceEquals(current, session))
            {
                _sessions.TryRemove(session.SessionId, out removed);
            }
        }
        finally
        {
            _registryGate.Release();
        }

        if (removed is not null)
        {
            await removed.DisposeAsync();
        }
    }

    /// <summary>
    /// Updates live transaction state and active database directly from the open database connection.
    /// Must be called while holding <see cref="DatabaseSession.Gate"/>.
    /// </summary>
    public async Task<SessionStatus> InspectStateAsync(DatabaseSession session, CancellationToken ct)
    {
        session.LastUsedAt = DateTimeOffset.UtcNow;

        if (session.Connection.State != ConnectionState.Open)
        {
            session.InTransaction = false;
            session.TransactionAborted = false;
            session.TransactionDepth = 0;
            return session.ToStatus();
        }

        switch (session.Kind)
        {
            case DatabaseKind.Sqlite:
                InspectSqlite(session);
                break;

            case DatabaseKind.SqlServer:
                await InspectSqlServerAsync(session, ct);
                break;

            case DatabaseKind.Postgres:
                await InspectPostgresAsync(session, ct);
                break;

            case DatabaseKind.MySql:
                await InspectMySqlAsync(session, ct);
                break;

            case DatabaseKind.Firebird:
                session.InTransaction = session.ManagedTransaction is not null;
                session.TransactionDepth = session.InTransaction ? 1 : 0;
                session.TransactionAborted = false;
                session.AutoCommit = !session.InTransaction;
                break;
        }

        return session.ToStatus();
    }

    /// <summary>
    /// Executes an explicit transaction control command (begin, commit, rollback, set_autocommit)
    /// on the session's open connection. Must be called while holding <see cref="DatabaseSession.Gate"/>.
    /// </summary>
    public async Task<SessionStatus> ExecuteTransactionActionAsync(
        DatabaseSession session,
        string action,
        bool? autoCommitValue,
        CancellationToken ct)
    {
        var normalized = (action ?? string.Empty).Trim().ToLowerInvariant();

        switch (normalized)
        {
            case "begin":
                await InspectStateAsync(session, ct);
                if (!session.InTransaction)
                {
                    if (session.Kind == DatabaseKind.Firebird)
                    {
                        session.ManagedTransaction = await session.Connection.BeginTransactionAsync(ct);
                    }
                    else
                    {
                        var sql = session.Kind switch
                        {
                            DatabaseKind.MySql => "START TRANSACTION;",
                            DatabaseKind.SqlServer => "BEGIN TRANSACTION;",
                            DatabaseKind.Postgres => "BEGIN;",
                            _ => "BEGIN TRANSACTION;"
                        };
                        await ExecuteNonQueryInternalAsync(session, sql, ct);
                        session.TrackedInTransaction = true;
                    }
                }
                break;

            case "commit":
                if (session.Kind == DatabaseKind.Firebird)
                {
                    if (session.ManagedTransaction is not null)
                    {
                        await session.ManagedTransaction.CommitAsync(ct);
                        await session.ManagedTransaction.DisposeAsync();
                        session.ManagedTransaction = null;
                    }
                }
                else
                {
                    await ExecuteNonQueryInternalAsync(session, "COMMIT;", ct);
                    session.TrackedInTransaction = false;
                    session.TransactionAborted = false;
                }
                break;

            case "rollback":
                if (session.Kind == DatabaseKind.Firebird)
                {
                    if (session.ManagedTransaction is not null)
                    {
                        await session.ManagedTransaction.RollbackAsync(ct);
                        await session.ManagedTransaction.DisposeAsync();
                        session.ManagedTransaction = null;
                    }
                }
                else
                {
                    await ExecuteNonQueryInternalAsync(session, "ROLLBACK;", ct);
                    session.TrackedInTransaction = false;
                    session.TransactionAborted = false;
                }
                break;

            case "set_autocommit":
            {
                var target = autoCommitValue ?? true;
                if (session.Kind == DatabaseKind.MySql)
                {
                    await ExecuteNonQueryInternalAsync(session, target ? "SET autocommit = 1;" : "SET autocommit = 0;", ct);
                    session.AutoCommit = target;
                    if (target) session.TrackedInTransaction = false;
                }
                else if (session.Kind == DatabaseKind.SqlServer)
                {
                    await ExecuteNonQueryInternalAsync(
                        session,
                        target ? "SET IMPLICIT_TRANSACTIONS OFF;" : "SET IMPLICIT_TRANSACTIONS ON;",
                        ct);
                    session.AutoCommit = target;
                }
                else
                {
                    if (!target && !session.InTransaction)
                    {
                        return await ExecuteTransactionActionAsync(session, "begin", null, ct);
                    }
                    if (target && session.InTransaction)
                    {
                        return await ExecuteTransactionActionAsync(session, "commit", null, ct);
                    }
                }
                break;
            }

            default:
                throw new ArgumentException($"Unsupported transaction action '{action}'.", nameof(action));
        }

        return await InspectStateAsync(session, ct);
    }

    private static async Task ExecuteNonQueryInternalAsync(DatabaseSession session, string sql, CancellationToken ct)
    {
        await using var cmd = session.Connection.CreateCommand();
        if (session.ManagedTransaction is not null)
        {
            cmd.Transaction = session.ManagedTransaction;
        }
        cmd.CommandText = sql;
        cmd.CommandTimeout = 30;
        await cmd.ExecuteNonQueryAsync(ct);
    }

    private static void InspectSqlite(DatabaseSession session)
    {
        if (session.Connection is SqliteConnection sqliteConn && sqliteConn.Handle is not null)
        {
            var isAutoCommit = SQLitePCL.raw.sqlite3_get_autocommit(sqliteConn.Handle) != 0;
            session.InTransaction = !isAutoCommit;
            session.TransactionDepth = session.InTransaction ? 1 : 0;
            session.TransactionAborted = false;
            session.AutoCommit = true;
            session.TrackedInTransaction = session.InTransaction;
        }
    }

    private static async Task InspectSqlServerAsync(DatabaseSession session, CancellationToken ct)
    {
        try
        {
            await using var cmd = session.Connection.CreateCommand();
            cmd.CommandText = "SELECT DB_NAME(), @@TRANCOUNT, CASE WHEN (@@OPTIONS & 2) = 2 THEN 0 ELSE 1 END, XACT_STATE();";
            cmd.CommandTimeout = 10;
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            if (await reader.ReadAsync(ct))
            {
                if (!reader.IsDBNull(0)) session.CurrentDatabase = reader.GetString(0);
                var tranCount = reader.IsDBNull(1) ? 0 : Convert.ToInt32(reader.GetValue(1));
                var autoCommit = reader.IsDBNull(2) || Convert.ToInt32(reader.GetValue(2)) != 0;
                var xactState = reader.IsDBNull(3) ? 0 : Convert.ToInt32(reader.GetValue(3));

                session.TransactionDepth = tranCount;
                session.InTransaction = tranCount > 0;
                session.AutoCommit = autoCommit;
                session.TransactionAborted = xactState == -1;
                session.TrackedInTransaction = session.InTransaction;
            }
        }
        catch
        {
            // Keep last known state if probe failed
        }
    }

    private static async Task InspectPostgresAsync(DatabaseSession session, CancellationToken ct)
    {
        try
        {
            await using var cmd = session.Connection.CreateCommand();
            cmd.CommandText = "SELECT current_database(), (txid_current_if_assigned() IS NOT NULL), (statement_timestamp() <> transaction_timestamp());";
            cmd.CommandTimeout = 10;
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            if (await reader.ReadAsync(ct))
            {
                if (!reader.IsDBNull(0)) session.CurrentDatabase = reader.GetString(0);
                var hasXid = !reader.IsDBNull(1) && reader.GetBoolean(1);
                var timestampsDiffer = !reader.IsDBNull(2) && reader.GetBoolean(2);

                session.TransactionAborted = false;
                session.InTransaction = hasXid || timestampsDiffer || session.TrackedInTransaction;
                session.TransactionDepth = session.InTransaction ? 1 : 0;
                session.AutoCommit = true;
            }
        }
        catch (PostgresException pgEx) when (pgEx.SqlState == "25P02")
        {
            // PostgreSQL aborted transaction block — must ROLLBACK before further statements succeed
            session.InTransaction = true;
            session.TransactionAborted = true;
            session.TransactionDepth = Math.Max(1, session.TransactionDepth);
            session.TrackedInTransaction = true;
        }
        catch
        {
            // Keep last known state
        }
    }

    private static async Task InspectMySqlAsync(DatabaseSession session, CancellationToken ct)
    {
        try
        {
            await using (var cmd = session.Connection.CreateCommand())
            {
                cmd.CommandText = "SELECT DATABASE(), @@autocommit;";
                cmd.CommandTimeout = 10;
                await using var reader = await cmd.ExecuteReaderAsync(ct);
                if (await reader.ReadAsync(ct))
                {
                    if (!reader.IsDBNull(0))
                    {
                        var db = reader.GetString(0);
                        if (!string.IsNullOrWhiteSpace(db)) session.CurrentDatabase = db;
                    }
                    if (!reader.IsDBNull(1))
                    {
                        session.AutoCommit = Convert.ToInt32(reader.GetValue(1)) != 0;
                    }
                }
            }

            // 1. Prefer performance_schema.events_transactions_current (authoritative even before table access)
            bool? liveInTx = null;
            try
            {
                await using var psCmd = session.Connection.CreateCommand();
                psCmd.CommandText = """
                    SELECT t.STATE, t.AUTOCOMMIT
                    FROM performance_schema.events_transactions_current t
                    JOIN performance_schema.threads th ON t.THREAD_ID = th.THREAD_ID
                    WHERE th.PROCESSLIST_ID = CONNECTION_ID()
                    LIMIT 1;
                    """;
                psCmd.CommandTimeout = 5;
                await using var psReader = await psCmd.ExecuteReaderAsync(ct);
                if (await psReader.ReadAsync(ct))
                {
                    var stateStr = psReader.IsDBNull(0) ? null : psReader.GetString(0);
                    var psAutoCommit = psReader.IsDBNull(1) ? null : psReader.GetString(1);
                    if (!string.IsNullOrWhiteSpace(stateStr))
                    {
                        liveInTx = stateStr.Equals("ACTIVE", StringComparison.OrdinalIgnoreCase) &&
                                   !string.Equals(psAutoCommit, "YES", StringComparison.OrdinalIgnoreCase);
                    }
                }
            }
            catch
            {
                // performance_schema may be disabled or lack SELECT privilege
            }

            // 2. Fallback to information_schema.INNODB_TRX (requires PROCESS privilege, detects active InnoDB tx)
            if (liveInTx is null)
            {
                try
                {
                    await using var trxCmd = session.Connection.CreateCommand();
                    trxCmd.CommandText = "SELECT 1 FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = CONNECTION_ID() LIMIT 1;";
                    trxCmd.CommandTimeout = 5;
                    var trxObj = await trxCmd.ExecuteScalarAsync(ct);
                    if (trxObj is not null and not DBNull)
                    {
                        liveInTx = true;
                    }
                }
                catch
                {
                    // INNODB_TRX may require PROCESS privilege
                }
            }

            session.InTransaction = liveInTx ?? session.TrackedInTransaction;
            session.TrackedInTransaction = session.InTransaction;
            session.TransactionDepth = session.InTransaction ? 1 : 0;
            session.TransactionAborted = false;
        }
        catch
        {
            // Keep last known state
        }
    }

    public async ValueTask DisposeAsync()
    {
        foreach (var (id, session) in _sessions)
        {
            if (_sessions.TryRemove(id, out _))
            {
                await session.DisposeAsync();
            }
        }
        _registryGate.Dispose();
    }

    public void Dispose()
    {
        foreach (var (id, session) in _sessions)
        {
            if (_sessions.TryRemove(id, out _))
            {
                session.DisposeAsync().AsTask().GetAwaiter().GetResult();
            }
        }
        _registryGate.Dispose();
    }
}
