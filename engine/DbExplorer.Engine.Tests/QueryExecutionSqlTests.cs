using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using DbExplorer.Engine.Services;

namespace DbExplorer.Engine.Tests;

public sealed class QueryExecutionSqlTests : IDisposable
{
    private readonly string _tempDir;

    public QueryExecutionSqlTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"dbexp-qexec-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        try { if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, true); } catch { }
    }

    [Theory]
    [InlineData(SshAuthType.Password, CredentialKind.SshPassword)]
    [InlineData(SshAuthType.PrivateKey, CredentialKind.SshKeyPassphrase)]
    public async Task QueryWithUnreadableCredentials_IdentifiesEachCredentialAndAllowsReplacement(
        SshAuthType authType, CredentialKind sshCredential)
    {
        var originalDb = new AppDatabase(new VaultService(null), _tempDir);
        var originalProjects = new ProjectService(originalDb);
        var project = originalProjects.CreateProject(new CreateProjectRequest("Budget", Path.Combine(_tempDir, "project")));
        var profile = originalProjects.UpsertSshProfile(project.Id, new(new SshProfile
        {
            Id = "", Name = "Bastion", Host = "localhost", Username = "test", AuthType = authType
        }, "original-ssh"));
        var connection = originalProjects.UpsertConnection(project.Id, new(new ConnectionConfig
        {
            Id = "", Name = "Budget MySQL", Kind = DatabaseKind.MySql, SshProfileId = profile.Id
        }, "original-db"));

        var vaultKey = Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
        var db = new AppDatabase(new VaultService(vaultKey), _tempDir);
        var projects = new ProjectService(db);
        using var tunnels = new SshTunnelManager(db);
        var exec = new QueryExecutionService(projects, db, new ProviderRegistry([new MySqlProvider()]), tunnels, new GridEditEngine());
        var request = new ExecuteQueryRequest(project.Id, connection.Id, "SELECT 1");
        var failed = await exec.ExecuteAsync(request, CancellationToken.None);
        Assert.Equal(CredentialKind.DatabasePassword, failed.UnreadableCredential);
        Assert.Contains(connection.Name, failed.Error);
        var test = await exec.TestConnectionAsync(project.Id, connection.Id, CancellationToken.None);
        Assert.False(test.Success);
        Assert.Equal(failed.Error, test.Message);

        var trial = await exec.TestAdHocConnectionAsync(project.Id, new(connection, "replacement-db"), CancellationToken.None);
        Assert.False(trial.Success);
        Assert.Contains(profile.Name, trial.Message);
        Assert.Equal("original-db", originalDb.GetDatabasePassword(connection));

        projects.UpsertConnection(project.Id, new(connection, "replacement-db"));
        var failedTunnel = await exec.ExecuteAsync(request, CancellationToken.None);
        Assert.Equal(sshCredential, failedTunnel.UnreadableCredential);
        Assert.Contains(profile.Name, failedTunnel.Error);
        projects.UpsertSshProfile(project.Id, new(profile, "replacement-ssh"));
        Assert.Equal("replacement-ssh", db.GetSshSecret(profile));
        Assert.Equal("replacement-db", db.GetDatabasePassword(connection));
    }

    [Fact]
    public async Task UnreadableCredentials_CanBeClearedOnConnectionsAndSshProfiles()
    {
        var originalDb = new AppDatabase(new VaultService(null), _tempDir);
        var originalProjects = new ProjectService(originalDb);
        var project = originalProjects.CreateProject(new CreateProjectRequest("Ops", Path.Combine(_tempDir, "project-clear")));

        var sshProfile = originalProjects.UpsertSshProfile(project.Id, new(new SshProfile
        {
            Id = "", Name = "Jump", Host = "localhost", Username = "ops", AuthType = SshAuthType.Password
        }, "original-ssh-pass"));
        var keyProfile = originalProjects.UpsertSshProfile(project.Id, new(new SshProfile
        {
            Id = "", Name = "KeyJump", Host = "localhost", Username = "ops", AuthType = SshAuthType.PrivateKey, PrivateKeyPath = "/tmp/id_ed25519"
        }, "original-passphrase"));
        var mysqlConn = originalProjects.UpsertConnection(project.Id, new(new ConnectionConfig
        {
            Id = "", Name = "Local MySQL", Kind = DatabaseKind.MySql, SshProfileId = sshProfile.Id
        }, "original-db-pass"));
        var sqlServerConn = originalProjects.UpsertConnection(project.Id, new(new ConnectionConfig
        {
            Id = "", Name = "Local SQL", Kind = DatabaseKind.SqlServer, SqlServerAuthMode = SqlServerAuthMode.WindowsIntegrated, Username = "sa"
        }, "stale-sql-pass"));

        var vaultKey = Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
        var db = new AppDatabase(new VaultService(vaultKey), _tempDir);
        var projects = new ProjectService(db);
        using var tunnels = new SshTunnelManager(db);
        var exec = new QueryExecutionService(projects, db, new ProviderRegistry([new MySqlProvider(), new SqlServerProvider()]), tunnels, new GridEditEngine());

        // Windows Integrated SQL Server auth ignores stale unreadable SecretRef
        Assert.Null(db.GetDatabasePassword(sqlServerConn));

        // Ad-hoc test with ClearPassword skips unreadable DB password and moves on to SSH profile check
        var adHoc = await exec.TestAdHocConnectionAsync(project.Id, new(mysqlConn, Password: null, ClearPassword: true), CancellationToken.None);
        Assert.False(adHoc.Success);
        Assert.Contains(sshProfile.Name, adHoc.Message);

        // Clearing DB password removes SecretRef permanently
        var clearedConn = projects.UpsertConnection(project.Id, new(mysqlConn, Password: null, ClearPassword: true));
        Assert.Null(clearedConn.SecretRef);
        Assert.Null(db.GetDatabasePassword(clearedConn));

        // Switching SSH profile from Password to PrivateKey without a new secret clears the old unreadable SecretRef
        var switchedSsh = projects.UpsertSshProfile(project.Id, new(sshProfile with { AuthType = SshAuthType.PrivateKey, PrivateKeyPath = "/tmp/id_ed25519" }, Secret: null));
        Assert.Null(switchedSsh.SecretRef);
        Assert.Null(db.GetSshSecret(switchedSsh));

        // Explicit ClearSecret removes an unreadable private-key passphrase
        var clearedKey = projects.UpsertSshProfile(project.Id, new(keyProfile, Secret: null, ClearSecret: true));
        Assert.Null(clearedKey.SecretRef);
        Assert.Null(db.GetSshSecret(clearedKey));
    }

    [Fact]
    public void SplitSqlServerGoBatches_IgnoresGoInsideStringsIdentifiersAndComments()
    {
        var sql = """
            SELECT 'line1
            GO
            line2' AS literal_txt, [GO] AS col_bracket;
            /* nested /* block
            GO
            comment */ still comment
            GO
            */
            -- GO
            GO
            SELECT 2 AS second_batch;
            GO -- trailing comment
            SELECT 3 AS third_batch;
            """;

        var batches = QueryExecutionService.SplitSqlServerGoBatches(sql);
        Assert.Equal(3, batches.Count);
        Assert.Contains("literal_txt", batches[0]);
        Assert.Contains("second_batch", batches[1]);
        Assert.Contains("third_batch", batches[2]);
    }

    [Theory]
    [InlineData("SELECT id, name FROM customers;", true)]
    [InlineData("-- comment\nSELECT * FROM orders WHERE note = 'INSERT INTO foo';", true)]
    [InlineData("INSERT INTO logs VALUES (1); SELECT * FROM logs;", false)]
    [InlineData("SELECT * INTO backup_orders FROM orders;", false)]
    [InlineData("UPDATE customers SET active = 0;", false)]
    [InlineData("SELECT 1; SELECT 2;", false)]
    public void IsSingleReadOnlySelect_ClassifiesSafely(string sql, bool expected)
    {
        Assert.Equal(expected, QueryExecutionService.IsSingleReadOnlySelect(sql));
    }

    [Fact]
    public void ResolveEffectiveDatabase_UsesDialectDefaultsAndOverrides()
    {
        var sqlServer = new ConnectionConfig { Id = "1", Name = "SS", Kind = DatabaseKind.SqlServer, Database = "app" };
        Assert.Equal("app", QueryExecutionService.ResolveEffectiveDatabase(sqlServer, null));
        Assert.Equal("staging", QueryExecutionService.ResolveEffectiveDatabase(sqlServer, "staging"));

        var sqlServerNoDb = new ConnectionConfig { Id = "2", Name = "SS2", Kind = DatabaseKind.SqlServer };
        Assert.Equal("master", QueryExecutionService.ResolveEffectiveDatabase(sqlServerNoDb, null));

        var pgNoDb = new ConnectionConfig { Id = "3", Name = "PG", Kind = DatabaseKind.Postgres };
        Assert.Equal("postgres", QueryExecutionService.ResolveEffectiveDatabase(pgNoDb, null));
    }

    [Fact]
    public async Task ExecuteAsync_IsolatesMultiStatementsCountsAffectedOnceAndVerifiesSqliteRowId()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        var registry = new ProviderRegistry([new SqliteProvider()]);
        var exec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine());

        var proj = projects.CreateProject(new CreateProjectRequest("Test", Path.Combine(_tempDir, "proj")));
        var dbPath = Path.Combine(_tempDir, "test.sqlite");
        var conn = projects.UpsertConnection(proj.Id, new UpsertConnectionRequest(
            new ConnectionConfig { Id = "", Name = "Local", Kind = DatabaseKind.Sqlite, FilePath = dbPath }, null));

        await exec.ExecuteAsync(new ExecuteQueryRequest(proj.Id, conn.Id, """
            CREATE TABLE first_t (id INTEGER PRIMARY KEY, label TEXT);
            INSERT INTO first_t VALUES (1, 'one');
            CREATE TABLE second_t (id INTEGER PRIMARY KEY, label TEXT);
            INSERT INTO second_t VALUES (1, 'two');
            CREATE TABLE shadowed (rowid TEXT, label TEXT);
            INSERT INTO shadowed VALUES ('dup', 'a'), ('dup', 'b');
            """), CancellationToken.None);

        await exec.GetSchemaAsync(proj.Id, conn.Id, forceRefresh: true, CancellationToken.None);

        // Multi-statement expression result must NOT fall back to first_t
        var multi = await exec.ExecuteAsync(new ExecuteQueryRequest(proj.Id, conn.Id,
            "SELECT label FROM first_t; SELECT id + 0 AS id FROM second_t;"), CancellationToken.None);
        Assert.Equal(2, multi.ResultSets?.Count);
        Assert.False(multi.ResultSets![1].Editability.Editable);

        // 1 INSERT + 2 SELECTs must report rowsAffected == 1 (not 2) and safeToRefresh == false
        var batch = await exec.ExecuteAsync(new ExecuteQueryRequest(proj.Id, conn.Id,
            "INSERT INTO first_t VALUES (2, 'two'); SELECT * FROM first_t; SELECT * FROM second_t;"), CancellationToken.None);
        Assert.Equal(1, batch.RowsAffected);
        Assert.False(batch.SafeToRefresh);

        // Shadowed SQLite rowid rejected, aliased literal rejected, unshadowed `_rowid_ AS _rowid_` accepted
        var shadowed = await exec.ExecuteAsync(new ExecuteQueryRequest(proj.Id, conn.Id,
            "SELECT rowid, label FROM shadowed;"), CancellationToken.None);
        Assert.False(shadowed.Editability.Editable);

        var aliased = await exec.ExecuteAsync(new ExecuteQueryRequest(proj.Id, conn.Id,
            "SELECT 1 AS _rowid_, label FROM shadowed;"), CancellationToken.None);
        Assert.False(aliased.Editability.Editable);

        var unshadowed = await exec.ExecuteAsync(new ExecuteQueryRequest(proj.Id, conn.Id,
            "SELECT _rowid_ AS _rowid_, label FROM shadowed;"), CancellationToken.None);
        Assert.True(unshadowed.Editability.Editable);
        Assert.Equal(["_rowid_"], unshadowed.Editability.KeyColumns);

        // Query runs recorded with databaseName
        var runs = appDb.ListQueryRuns(proj.Id, 10);
        Assert.NotEmpty(runs);
        Assert.Equal("test.sqlite", runs[0].DatabaseName);
    }

    [Fact]
    public async Task ExecuteAsync_ServerSidePagingAndSortingPreservesEditability()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata-page"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        var registry = new ProviderRegistry([new SqliteProvider()]);
        var exec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine());

        var proj = projects.CreateProject(new CreateProjectRequest("Paging", Path.Combine(_tempDir, "proj-page")));
        var dbPath = Path.Combine(_tempDir, "paging.sqlite");
        var conn = projects.UpsertConnection(proj.Id, new UpsertConnectionRequest(
            new ConnectionConfig { Id = "", Name = "Local", Kind = DatabaseKind.Sqlite, FilePath = dbPath }, null));

        await exec.ExecuteAsync(new ExecuteQueryRequest(proj.Id, conn.Id, """
            CREATE TABLE items (id INTEGER PRIMARY KEY, score INTEGER);
            INSERT INTO items VALUES (1, 50), (2, 10), (3, 40), (4, 20), (5, 30);
            """), CancellationToken.None);
        await exec.GetSchemaAsync(proj.Id, conn.Id, forceRefresh: true, CancellationToken.None);

        // Page 1 (2 rows) sorted by score DESC -> scores 50, 40, hasMore = true, still editable!
        var p1 = await exec.ExecuteAsync(new ExecuteQueryRequest(
            proj.Id, conn.Id, "SELECT * FROM items;", Page: 1, PageSize: 2, SortColumn: "score", SortDirection: "desc"),
            CancellationToken.None);
        Assert.Null(p1.Error);
        Assert.Equal(2, p1.Rows.Count);
        Assert.True(p1.HasMore);
        Assert.Equal(50L, Convert.ToInt64(p1.Rows[0][1]));
        Assert.Equal(40L, Convert.ToInt64(p1.Rows[1][1]));
        Assert.True(p1.Editability.Editable);

        // Page 3 (last 1 row) -> score 10, hasMore = false
        var p3 = await exec.ExecuteAsync(new ExecuteQueryRequest(
            proj.Id, conn.Id, "SELECT * FROM items;", Page: 3, PageSize: 2, SortColumn: "score", SortDirection: "desc"),
            CancellationToken.None);
        Assert.Null(p3.Error);
        Assert.Single(p3.Rows);
        Assert.False(p3.HasMore);
        Assert.Equal(10L, Convert.ToInt64(p3.Rows[0][1]));
        Assert.True(p3.Editability.Editable);
    }

    [Fact]
    public void BuildPagedSortedSql_FormatsPerDialectAndWrapsLimitedQueries()
    {
        var mysql = new MySqlProvider();
        Assert.Equal(
            "SELECT * FROM `budget`.`payment` ORDER BY `amount` DESC LIMIT 101 OFFSET 100",
            QueryExecutionService.BuildPagedSortedSql("SELECT * FROM `budget`.`payment`;", DatabaseKind.MySql, mysql, 100, 101, "amount", "desc"));

        // Replaces existing top-level ORDER BY cleanly
        Assert.Equal(
            "SELECT * FROM `budget`.`payment` ORDER BY `date` ASC LIMIT 51 OFFSET 0",
            QueryExecutionService.BuildPagedSortedSql("SELECT * FROM `budget`.`payment` ORDER BY id DESC;", DatabaseKind.MySql, mysql, 0, 51, "date", "asc"));

        // SQL Server adds ORDER BY (SELECT NULL) when unsorted
        var sqlServer = new SqlServerProvider();
        Assert.Equal(
            "SELECT * FROM [dbo].[orders] ORDER BY (SELECT NULL) OFFSET 100 ROWS FETCH NEXT 101 ROWS ONLY",
            QueryExecutionService.BuildPagedSortedSql("SELECT * FROM [dbo].[orders];", DatabaseKind.SqlServer, sqlServer, 100, 101, null, null));

        // Firebird uses ROWS m TO n
        var firebird = new FirebirdProvider();
        Assert.Equal(
            "SELECT * FROM \"ORDERS\" ORDER BY \"TOTAL\" ASC ROWS 101 TO 201",
            QueryExecutionService.BuildPagedSortedSql("SELECT * FROM \"ORDERS\";", DatabaseKind.Firebird, firebird, 100, 101, "TOTAL", "asc"));
        Assert.Equal(
            "SELECT * FROM (SELECT FIRST 1 * FROM \"PO\") \"_dbexp_page\" ROWS 1 TO 101",
            QueryExecutionService.BuildPagedSortedSql("SELECT FIRST 1 * FROM \"PO\";", DatabaseKind.Firebird, firebird, 0, 101, null, null));

        // Existing LIMIT query wraps as derived table
        Assert.Equal(
            "SELECT * FROM (SELECT * FROM `budget`.`payment` LIMIT 50) _dbexp_page ORDER BY `id` DESC LIMIT 26 OFFSET 25",
            QueryExecutionService.BuildPagedSortedSql("SELECT * FROM `budget`.`payment` LIMIT 50;", DatabaseKind.MySql, mysql, 25, 26, "id", "desc"));

        // P1: SQL Server must NOT wrap queries with unnamed columns like `SELECT 1 UNION ALL SELECT 2`
        var unnamedUnion = QueryExecutionService.TryBuildPagedSortedSql(
            "SELECT 1 UNION ALL SELECT 2;", DatabaseKind.SqlServer, sqlServer, 0, 101, null, null);
        Assert.False(unnamedUnion.Applied);
        Assert.Equal("SELECT 1 UNION ALL SELECT 2", unnamedUnion.Sql);

        // Named UNION on SQL Server can wrap safely
        var namedUnion = QueryExecutionService.TryBuildPagedSortedSql(
            "SELECT id FROM a UNION ALL SELECT id FROM b;", DatabaseKind.SqlServer, sqlServer, 0, 101, null, null);
        Assert.True(namedUnion.Applied);
        Assert.Contains("SELECT * FROM (SELECT id FROM a UNION ALL SELECT id FROM b) _dbexp_page", namedUnion.Sql);

        // P2: SQL Server CTE with TOP cannot be rewritten and must report Applied = false
        var cteTop = QueryExecutionService.TryBuildPagedSortedSql(
            "WITH cte AS (SELECT 1 AS id) SELECT TOP 10 id FROM cte;", DatabaseKind.SqlServer, sqlServer, 10, 11, "id", "asc");
        Assert.False(cteTop.Applied);
        Assert.Equal("WITH cte AS (SELECT 1 AS id) SELECT TOP 10 id FROM cte", cteTop.Sql);

        // P2: SQL Server table preview uses PK tie-breaker instead of ORDER BY (SELECT NULL)
        var pkPreview = QueryExecutionService.TryBuildPagedSortedSql(
            "SELECT * FROM [dbo].[orders];", DatabaseKind.SqlServer, sqlServer, 0, 101, null, null, ["id"]);
        Assert.True(pkPreview.Applied);
        Assert.Equal(
            "SELECT * FROM [dbo].[orders] ORDER BY [id] ASC OFFSET 0 ROWS FETCH NEXT 101 ROWS ONLY",
            pkPreview.Sql);

        // P2: Sorting by non-unique column appends PK tie-breaker
        var sortedWithTieBreaker = QueryExecutionService.TryBuildPagedSortedSql(
            "SELECT * FROM `budget`.`payment`;", DatabaseKind.MySql, mysql, 100, 101, "category_id", "desc", ["id"]);
        Assert.True(sortedWithTieBreaker.Applied);
        Assert.Equal(
            "SELECT * FROM `budget`.`payment` ORDER BY `category_id` DESC, `id` ASC LIMIT 101 OFFSET 100",
            sortedWithTieBreaker.Sql);
    }

    [Fact]
    public async Task ExecuteAsync_TrailingLineCommentAndDuplicateSortValuesPageDeterministically()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata-comment-page"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        var registry = new ProviderRegistry([new SqliteProvider()]);
        var exec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine());

        var proj = projects.CreateProject(new CreateProjectRequest("CommentPaging", Path.Combine(_tempDir, "proj-comment-page")));
        var dbPath = Path.Combine(_tempDir, "comment-paging.sqlite");
        var conn = projects.UpsertConnection(proj.Id, new UpsertConnectionRequest(
            new ConnectionConfig { Id = "", Name = "Local", Kind = DatabaseKind.Sqlite, FilePath = dbPath }, null));

        await exec.ExecuteAsync(new ExecuteQueryRequest(proj.Id, conn.Id, """
            CREATE TABLE items (id INTEGER PRIMARY KEY, bucket INTEGER);
            INSERT INTO items VALUES (1, 10), (2, 10), (3, 10), (4, 20);
            """), CancellationToken.None);
        await exec.GetSchemaAsync(proj.Id, conn.Id, forceRefresh: true, CancellationToken.None);

        // Regression test: trailing `-- ascending` line comment must not swallow LIMIT/OFFSET
        var commentSql = "SELECT id FROM items ORDER BY id -- ascending";
        var cp1 = await exec.ExecuteAsync(
            new ExecuteQueryRequest(proj.Id, conn.Id, commentSql, Page: 1, PageSize: 1),
            CancellationToken.None);
        Assert.Null(cp1.Error);
        Assert.True(cp1.CanPageAndSort);
        Assert.True(cp1.HasMore);
        Assert.Single(cp1.Rows);
        Assert.Equal(1L, Convert.ToInt64(cp1.Rows[0][0]));

        var cp2 = await exec.ExecuteAsync(
            new ExecuteQueryRequest(proj.Id, conn.Id, commentSql, Page: 2, PageSize: 1),
            CancellationToken.None);
        Assert.Null(cp2.Error);
        Assert.True(cp2.CanPageAndSort);
        Assert.True(cp2.HasMore);
        Assert.Single(cp2.Rows);
        Assert.Equal(2L, Convert.ToInt64(cp2.Rows[0][0]));

        // Duplicate sort column values break ties deterministically via PK (`id ASC`) across pages
        var dupP1 = await exec.ExecuteAsync(
            new ExecuteQueryRequest(proj.Id, conn.Id, "SELECT * FROM items;", Page: 1, PageSize: 2, SortColumn: "bucket", SortDirection: "asc"),
            CancellationToken.None);
        var dupP2 = await exec.ExecuteAsync(
            new ExecuteQueryRequest(proj.Id, conn.Id, "SELECT * FROM items;", Page: 2, PageSize: 2, SortColumn: "bucket", SortDirection: "asc"),
            CancellationToken.None);
        Assert.Equal([1L, 2L], dupP1.Rows.Select(r => Convert.ToInt64(r[0])).ToArray());
        Assert.Equal([3L, 4L], dupP2.Rows.Select(r => Convert.ToInt64(r[0])).ToArray());
    }

    [Fact]
    public void GridFilterSql_HandlesFirebirdParametersAndRejectsFirebirdCtes()
    {
        var firebird = new FirebirdProvider();
        Assert.Null(GridFilterSql.WrapSource("WITH c AS (SELECT 1 AS id FROM RDB$DATABASE) SELECT * FROM c;", DatabaseKind.Firebird));

        var source = GridFilterSql.WrapSource("SELECT * FROM \"ORDERS\";", DatabaseKind.Firebird);
        Assert.NotNull(source);

        var parameters = new List<(string Name, object Value)>();
        var sql = GridFilterSql.Apply(source!, firebird, [new ResultFilter("NOTE", "contains", "100% AbC")], parameters);
        Assert.Contains("LOWER(CAST(\"NOTE\" AS varchar(8191))) LIKE @p0 ESCAPE '!'", sql);
        Assert.DoesNotContain("LOWER(@p0)", sql);
        Assert.Equal([("@p0", (object)"%100!% abc%")], parameters);
    }

    [Fact]
    public async Task ExecuteAsync_NumericQuickFilterMatchesSqliteRealWholeNumber()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"dbexp_numfilter_{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            var sqliteFile = Path.Combine(tempRoot, "nums.sqlite");
            var appDb = new AppDatabase(new VaultService(null), tempRoot);
            var projects = new ProjectService(appDb);
            var project = projects.CreateProject(new CreateProjectRequest("NumFilter", Path.Combine(tempRoot, "proj")));
            var conn = projects.UpsertConnection(project.Id, new UpsertConnectionRequest(new ConnectionConfig
            {
                Id = "", Name = "Nums", Kind = DatabaseKind.Sqlite, FilePath = sqliteFile
            }));
            using var tunnels = new SshTunnelManager(appDb);
            var qsvc = new QueryExecutionService(projects, appDb, new ProviderRegistry([new SqliteProvider()]), tunnels, new GridEditEngine());

            var ct = TestContext.Current.CancellationToken;
            await qsvc.ExecuteAsync(new ExecuteQueryRequest(project.Id, conn.Id, """
                CREATE TABLE prices (id INTEGER PRIMARY KEY, amount REAL NOT NULL);
                INSERT INTO prices VALUES (1, 10.0), (2, 12.5);
                """), ct);

            var filtered = await qsvc.ExecuteAsync(new ExecuteQueryRequest(
                project.Id,
                conn.Id,
                "SELECT id, amount FROM prices",
                Filters: [new ResultFilter("amount", "equals", "10", "number")]
            ), ct);

            Assert.Null(filtered.Error);
            var row = Assert.Single(filtered.Rows);
            Assert.Equal(1L, Convert.ToInt64(row[0]));
        }
        finally
        {
            Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
            Directory.Delete(tempRoot, recursive: true);
        }
    }
}
