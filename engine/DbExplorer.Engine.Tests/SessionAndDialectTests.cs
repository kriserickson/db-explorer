using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using DbExplorer.Engine.Services;

namespace DbExplorer.Engine.Tests;

public sealed class SessionAndDialectTests : IDisposable
{
    private readonly string _tempDir;

    public SessionAndDialectTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"dbexp-session-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        try { if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, true); } catch { }
    }

    [Fact]
    public async Task PersistentSession_PreservesTemporaryTablesAcrossSeparateExecutionsAndDropsOnClose()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        using var sessions = new DatabaseSessionManager();
        var registry = new ProviderRegistry([new SqliteProvider()]);
        var exec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine(), sessions);

        var proj = projects.CreateProject(new CreateProjectRequest("SessionTest", Path.Combine(_tempDir, "proj")));
        var dbPath = Path.Combine(_tempDir, "session.sqlite");
        var conn = projects.UpsertConnection(proj.Id, new UpsertConnectionRequest(
            new ConnectionConfig { Id = "", Name = "Local", Kind = DatabaseKind.Sqlite, FilePath = dbPath }, null));

        const string sessionId = "tab_session_1";

        // 1. Create temp table and insert rows in first call
        var createRes = await exec.ExecuteAsync(new ExecuteQueryRequest(
            proj.Id,
            conn.Id,
            """
            CREATE TEMPORARY TABLE tmp_example (
                id INT PRIMARY KEY,
                label VARCHAR(50)
            );
            INSERT INTO tmp_example (id, label)
            VALUES (1, 'Example'), (2, 'Another example');
            """,
            SessionId: sessionId), CancellationToken.None);

        Assert.Null(createRes.Error);
        Assert.NotNull(createRes.Session);
        Assert.True(createRes.Session!.IsOpen);
        Assert.False(createRes.Session.InTransaction);

        // 2. Subsequent SELECT on the same session sees tmp_example!
        var selectRes = await exec.ExecuteAsync(new ExecuteQueryRequest(
            proj.Id,
            conn.Id,
            "SELECT id, label FROM tmp_example ORDER BY id;",
            SessionId: sessionId), CancellationToken.None);

        Assert.Null(selectRes.Error);
        Assert.Equal(2, selectRes.Rows.Count);
        Assert.Equal("Example", selectRes.Rows[0][1]?.ToString());
        Assert.Equal("Another example", selectRes.Rows[1][1]?.ToString());

        // 3. Closing/resetting the session drops the temp table cleanly
        Assert.True(await exec.CloseSessionAsync(sessionId));
        Assert.Null(exec.GetSessionStatus(sessionId));

        var afterCloseRes = await exec.ExecuteAsync(new ExecuteQueryRequest(
            proj.Id,
            conn.Id,
            "SELECT id, label FROM tmp_example;",
            SessionId: sessionId), CancellationToken.None);

        Assert.NotNull(afterCloseRes.Error);
        Assert.Contains("no such table", afterCloseRes.Error, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task PersistentSession_TracksLiveTransactionsViaSqlAndTransactionEndpoints()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata-tx"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        using var sessions = new DatabaseSessionManager();
        var registry = new ProviderRegistry([new SqliteProvider()]);
        var exec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine(), sessions);

        var proj = projects.CreateProject(new CreateProjectRequest("TxTest", Path.Combine(_tempDir, "proj-tx")));
        var dbPath = Path.Combine(_tempDir, "tx.sqlite");
        var conn = projects.UpsertConnection(proj.Id, new UpsertConnectionRequest(
            new ConnectionConfig { Id = "", Name = "Local", Kind = DatabaseKind.Sqlite, FilePath = dbPath }, null));

        const string sessionId = "tab_tx_1";

        await exec.ExecuteAsync(new ExecuteQueryRequest(
            proj.Id, conn.Id, "CREATE TABLE ledger (id INTEGER PRIMARY KEY, note TEXT);", SessionId: sessionId),
            CancellationToken.None);

        // Start transaction via SQL -> live status reports InTransaction = true
        var beginSql = await exec.ExecuteAsync(new ExecuteQueryRequest(
            proj.Id, conn.Id, "BEGIN TRANSACTION; INSERT INTO ledger VALUES (1, 'uncommitted');", SessionId: sessionId),
            CancellationToken.None);
        Assert.Null(beginSql.Error);
        Assert.True(beginSql.Session?.InTransaction);

        // Rollback via Session Transaction API -> row is rolled back and InTransaction = false
        var rb = await exec.ExecuteSessionTransactionAsync(
            sessionId,
            new SessionTransactionRequest(proj.Id, conn.Id, "rollback"),
            CancellationToken.None);
        Assert.Null(rb.Error);
        Assert.False(rb.Session.InTransaction);

        var checkAfterRb = await exec.ExecuteAsync(new ExecuteQueryRequest(
            proj.Id, conn.Id, "SELECT COUNT(*) FROM ledger;", SessionId: sessionId),
            CancellationToken.None);
        Assert.Equal(0L, Convert.ToInt64(checkAfterRb.Rows[0][0]));

        // Begin via Session Transaction API -> insert -> Commit via Session Transaction API
        var beginApi = await exec.ExecuteSessionTransactionAsync(
            sessionId,
            new SessionTransactionRequest(proj.Id, conn.Id, "begin"),
            CancellationToken.None);
        Assert.Null(beginApi.Error);
        Assert.True(beginApi.Session.InTransaction);

        var ins = await exec.ExecuteAsync(new ExecuteQueryRequest(
            proj.Id, conn.Id, "INSERT INTO ledger VALUES (2, 'committed');", SessionId: sessionId),
            CancellationToken.None);
        Assert.Null(ins.Error);
        Assert.True(ins.Session?.InTransaction);

        var commitApi = await exec.ExecuteSessionTransactionAsync(
            sessionId,
            new SessionTransactionRequest(proj.Id, conn.Id, "commit"),
            CancellationToken.None);
        Assert.Null(commitApi.Error);
        Assert.False(commitApi.Session.InTransaction);

        // Verify persisted on a separate ephemeral connection
        var externalCheck = await exec.ExecuteAsync(new ExecuteQueryRequest(
            proj.Id, conn.Id, "SELECT note FROM ledger WHERE id = 2;"),
            CancellationToken.None);
        Assert.Single(externalCheck.Rows);
        Assert.Equal("committed", externalCheck.Rows[0][0]?.ToString());
    }

    [Fact]
    public void SqlDialectLexer_HandlesMySqlHashCommentsBackslashEscapesAndPostgresDollarQuoting()
    {
        // MySQL `#` comment containing semicolons and keywords
        var mysqlScript = """
            # Create temp table; with semicolon in comment
            CREATE TEMPORARY TABLE tmp_example (
                id INT PRIMARY KEY,
                label VARCHAR(50)
            );
            # Insert escaped quote \' and semicolon ;
            INSERT INTO tmp_example VALUES (1, 'It\'s; fine # not a comment');
            SELECT id, label FROM tmp_example # trailing hash comment
            """;

        var mysqlStmts = SqlDialectLexer.SplitTopLevelStatements(mysqlScript, DatabaseKind.MySql);
        Assert.Equal(3, mysqlStmts.Count);
        Assert.Contains("CREATE TEMPORARY TABLE", mysqlStmts[0]);
        Assert.Contains("It\\'s; fine # not a comment", mysqlStmts[1]);
        Assert.Contains("SELECT id, label FROM tmp_example", mysqlStmts[2]);

        // MySQL leading & trailing `#` comments still classify as single read-only SELECT and paginate safely on newline
        var mysqlSelect = "# fetch rows\nSELECT id, label FROM tmp_example # trailing comment";
        Assert.True(QueryExecutionService.IsSingleReadOnlySelect(mysqlSelect, DatabaseKind.MySql));
        Assert.True(SqlDialectLexer.EndsInLineComment(mysqlSelect, DatabaseKind.MySql));
        Assert.False(SqlDialectLexer.EndsInLineComment("SELECT '#' FROM t", DatabaseKind.MySql));

        var mysqlProvider = new MySqlProvider();
        var paged = QueryExecutionService.BuildPagedSortedSql(mysqlSelect, DatabaseKind.MySql, mysqlProvider, 0, 101, null, null);
        Assert.Contains("# trailing comment\nLIMIT 101 OFFSET 0", paged);

        // PostgreSQL dollar-quoted function body containing semicolons must stay one statement
        var pgScript = """
            CREATE FUNCTION add_one(x int) RETURNS int LANGUAGE plpgsql AS $$
            BEGIN
                RETURN x + 1;
            END;
            $$;
            SELECT add_one(41);
            """;
        var pgStmts = SqlDialectLexer.SplitTopLevelStatements(pgScript, DatabaseKind.Postgres);
        Assert.Equal(2, pgStmts.Count);
        Assert.Contains("RETURN x + 1;", pgStmts[0]);
        Assert.Equal("SELECT add_one(41)", pgStmts[1]);

        // SQLite CREATE TRIGGER ... BEGIN ... END; keeps internal semicolon inside single statement
        var sqliteScript = """
            CREATE TRIGGER trg_audit AFTER INSERT ON items
            BEGIN
                INSERT INTO audit_log(msg) VALUES ('added');
            END;
            SELECT * FROM items;
            """;
        var sqliteStmts = SqlDialectLexer.SplitTopLevelStatements(sqliteScript, DatabaseKind.Sqlite);
        Assert.Equal(2, sqliteStmts.Count);
        Assert.Contains("INSERT INTO audit_log", sqliteStmts[0]);
        Assert.Equal("SELECT * FROM items", sqliteStmts[1]);
    }

    [Fact]
    public void SqlDialectLexer_TracksMySqlTransactionBoundariesAndTempTableNoImplicitCommit()
    {
        var inTx = false;
        inTx = SqlDialectLexer.UpdateTrackedTransactionState("START TRANSACTION;", DatabaseKind.MySql, inTx, currentAutoCommit: true);
        Assert.True(inTx);

        // CREATE TEMPORARY TABLE does NOT implicitly commit in MySQL
        inTx = SqlDialectLexer.UpdateTrackedTransactionState("CREATE TEMPORARY TABLE tmp_x (id INT);", DatabaseKind.MySql, inTx, currentAutoCommit: true);
        Assert.True(inTx);

        // ROLLBACK TO SAVEPOINT does NOT close outer transaction
        inTx = SqlDialectLexer.UpdateTrackedTransactionState("SAVEPOINT s1; ROLLBACK TO SAVEPOINT s1;", DatabaseKind.MySql, inTx, currentAutoCommit: true);
        Assert.True(inTx);

        // Regular COMMIT closes transaction
        inTx = SqlDialectLexer.UpdateTrackedTransactionState("COMMIT;", DatabaseKind.MySql, inTx, currentAutoCommit: true);
        Assert.False(inTx);
    }
}
