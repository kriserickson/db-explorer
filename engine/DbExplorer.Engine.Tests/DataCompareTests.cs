using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using DbExplorer.Engine.Services;
using Microsoft.Data.Sqlite;

namespace DbExplorer.Engine.Tests;

public sealed class DataCompareTests
{
    [Fact]
    public async Task ComparesRowsByPrimaryKeyAndCustomKeysWithoutMutatingTarget()
    {
        var directory = Directory.CreateTempSubdirectory("dbexplorer-datacompare-");
        try
        {
            var (projects, queries, compare, project, srcConn, tgtConn, srcPath, tgtPath) = CreateHarness(directory);
            await Exec(srcPath, """
                CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, name TEXT, price REAL, src_only TEXT);
                INSERT INTO products VALUES
                  (1, 'SKU-1', 'Widget', 10.0, 'a'),
                  (2, 'SKU-2', 'Gadget Pro', 25.5, 'b'),
                  (3, 'SKU-3', 'Sprocket', NULL, 'c');
                """);
            await Exec(tgtPath, """
                CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, name TEXT, price REAL, tgt_only TEXT);
                INSERT INTO products VALUES
                  (1, 'SKU-1', 'Widget', 10, 'x'),
                  (2, 'SKU-2', 'Gadget', 25.5, 'y'),
                  (4, 'SKU-4', 'Extra', 99.0, 'z');
                """);

            var ct = TestContext.Current.CancellationToken;
            // 1. Default primary key match (id)
            var result = await compare.CompareAsync(project.Id, new DataCompareRequest(
                new DataTableEndpoint(srcConn.Id, null, "main", "products"),
                new DataTableEndpoint(tgtConn.Id, null, "main", "products")), ct);

            Assert.Equal(["id"], result.KeyColumns);
            Assert.Equal(["sku", "name", "price"], result.ComparedColumns);
            Assert.Equal(["src_only"], result.SourceOnlyColumns);
            Assert.Equal(["tgt_only"], result.TargetOnlyColumns);
            Assert.Equal(3, result.SourceRowCount);
            Assert.Equal(3, result.TargetRowCount);
            Assert.Equal(1, result.MatchingRowCount); // id=1 matches (10.0 == 10)
            Assert.Equal(1, result.MissingInTargetCount); // id=3
            Assert.Equal(1, result.OnlyInTargetCount); // id=4
            Assert.Equal(1, result.DifferentRowCount); // id=2 name differs
            Assert.Equal(0, result.InconclusiveRowCount);
            Assert.True(result.HasExecutableSql);

            var diffRow = Assert.Single(result.Differences, d => d.Kind == "different");
            Assert.Equal(["name"], diffRow.ChangedColumns);
            Assert.Contains("INSERT INTO \"products\"", result.SyncSql);
            Assert.Contains("UPDATE \"products\" SET \"name\" = 'Gadget Pro' WHERE \"id\" = 2;", result.SyncSql);
            Assert.Contains("-- DELETE FROM \"products\" WHERE \"id\" = 4;", result.SyncSql);

            // 2. Custom key column match (sku) + selective compare columns (price only -> id=2 matches on price!)
            var custom = await compare.CompareAsync(project.Id, new DataCompareRequest(
                new DataTableEndpoint(srcConn.Id, null, "main", "products"),
                new DataTableEndpoint(tgtConn.Id, null, "main", "products"),
                KeyColumns: ["sku"],
                CompareColumns: ["price"]), ct);

            Assert.Equal(["sku"], custom.KeyColumns);
            Assert.Equal(["price"], custom.ComparedColumns);
            Assert.Equal(2, custom.MatchingRowCount);
            Assert.Equal(0, custom.DifferentRowCount);
            Assert.Equal(1, custom.MissingInTargetCount);
            Assert.Equal(1, custom.OnlyInTargetCount);

            // 3. Rejects comparing a table to itself
            await Assert.ThrowsAsync<ArgumentException>(() => compare.CompareAsync(project.Id, new DataCompareRequest(
                new DataTableEndpoint(srcConn.Id, null, "main", "products"),
                new DataTableEndpoint(srcConn.Id, null, "main", "products")), ct));

            // 4. Target table remains untouched
            var check = await queries.ExecuteAsync(new(project.Id, tgtConn.Id, "SELECT COUNT(*) FROM products;"), ct);
            Assert.Equal(3L, Convert.ToInt64(check.Rows[0][0]));
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task BlocksExecutableSyncSqlWhenMatchKeyHasDuplicates()
    {
        var directory = Directory.CreateTempSubdirectory("dbexplorer-datacompare-dupes-");
        try
        {
            var (_, _, compare, project, srcConn, tgtConn, srcPath, tgtPath) = CreateHarness(directory);
            await Exec(srcPath, """
                CREATE TABLE items (id INTEGER PRIMARY KEY, code TEXT NOT NULL, label TEXT);
                INSERT INTO items VALUES (1, 'DUP', 'NewLabel');
                """);
            await Exec(tgtPath, """
                CREATE TABLE items (id INTEGER PRIMARY KEY, code TEXT NOT NULL, label TEXT);
                INSERT INTO items VALUES (1, 'DUP', 'OldA'), (2, 'DUP', 'OldB');
                """);

            var result = await compare.CompareAsync(project.Id, new DataCompareRequest(
                new DataTableEndpoint(srcConn.Id, null, "main", "items"),
                new DataTableEndpoint(tgtConn.Id, null, "main", "items"),
                KeyColumns: ["code"],
                CompareColumns: ["label"]), TestContext.Current.CancellationToken);

            Assert.Equal(1, result.DuplicateTargetKeys);
            Assert.False(result.HasExecutableSql);
            Assert.All(result.SyncSql.Split('\n'), line => Assert.StartsWith("--", line.TrimStart()));
            Assert.Contains("BLOCKED", result.SyncSql);
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task PreservesBinaryBlobTypeWhenApplyingGeneratedSqliteSyncSql()
    {
        var directory = Directory.CreateTempSubdirectory("dbexplorer-datacompare-blob-");
        try
        {
            var (_, queries, compare, project, srcConn, tgtConn, srcPath, tgtPath) = CreateHarness(directory);
            await Exec(srcPath, """
                CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload BLOB);
                INSERT INTO blobs VALUES (1, X'DEADBEEF'), (2, X'0102');
                """);
            await Exec(tgtPath, """
                CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload BLOB);
                INSERT INTO blobs VALUES (1, X'CAFEBABE');
                """);

            var ct = TestContext.Current.CancellationToken;
            var result = await compare.CompareAsync(project.Id, new DataCompareRequest(
                new DataTableEndpoint(srcConn.Id, null, "main", "blobs"),
                new DataTableEndpoint(tgtConn.Id, null, "main", "blobs")), ct);

            Assert.Contains("X'DEADBEEF'", result.SyncSql);
            Assert.Contains("X'0102'", result.SyncSql);
            Assert.DoesNotContain("'0xDEADBEEF'", result.SyncSql);

            // Apply the generated sync SQL directly to SQLite target and verify typeof(payload) remains 'blob'
            await Exec(tgtPath, result.SyncSql);
            var types = await queries.ExecuteAsync(new(project.Id, tgtConn.Id, "SELECT id, typeof(payload), hex(payload) FROM blobs ORDER BY id;"), ct);
            Assert.Equal("blob", types.Rows[0][1]);
            Assert.Equal("DEADBEEF", types.Rows[0][2]);
            Assert.Equal("blob", types.Rows[1][1]);
            Assert.Equal("0102", types.Rows[1][2]);
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task MarksUnmatchedRowsInconclusiveAndOmitsSyncSqlWhenOtherSideIsTruncated()
    {
        var directory = Directory.CreateTempSubdirectory("dbexplorer-datacompare-trunc-");
        try
        {
            var (_, _, compare, project, srcConn, tgtConn, srcPath, tgtPath) = CreateHarness(directory);
            await Exec(srcPath, """
                CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT);
                INSERT INTO t VALUES (2, 'two');
                """);
            await Exec(tgtPath, """
                CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT);
                INSERT INTO t VALUES (1, 'one'), (2, 'two');
                """);

            var result = await compare.CompareAsync(project.Id, new DataCompareRequest(
                new DataTableEndpoint(srcConn.Id, null, "main", "t"),
                new DataTableEndpoint(tgtConn.Id, null, "main", "t"),
                MaxRows: 1), TestContext.Current.CancellationToken);

            Assert.True(result.TargetTruncated);
            Assert.False(result.SourceTruncated);
            Assert.Equal(0, result.MissingInTargetCount);
            Assert.Equal(1, result.InconclusiveRowCount);
            Assert.Equal(1, result.OnlyInTargetCount);
            Assert.False(result.HasExecutableSql);
            Assert.DoesNotContain("INSERT INTO", result.SyncSql);
            Assert.Contains(result.Differences, d => d.Kind == "inconclusive");
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task PreservesSmallFloatingPointPrecisionWithoutDecimalRounding()
    {
        var directory = Directory.CreateTempSubdirectory("dbexplorer-datacompare-float-");
        try
        {
            var (_, _, compare, project, srcConn, tgtConn, srcPath, tgtPath) = CreateHarness(directory);
            await Exec(srcPath, """
                CREATE TABLE measurements (id INTEGER PRIMARY KEY, reading REAL);
                INSERT INTO measurements VALUES (1, 1e-40);
                """);
            await Exec(tgtPath, """
                CREATE TABLE measurements (id INTEGER PRIMARY KEY, reading REAL);
                INSERT INTO measurements VALUES (1, 2e-40);
                """);

            var result = await compare.CompareAsync(project.Id, new DataCompareRequest(
                new DataTableEndpoint(srcConn.Id, null, "main", "measurements"),
                new DataTableEndpoint(tgtConn.Id, null, "main", "measurements")), TestContext.Current.CancellationToken);

            Assert.Equal(0, result.MatchingRowCount);
            Assert.Equal(1, result.DifferentRowCount);
            Assert.Contains("1E-40", result.SyncSql, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("= 0 WHERE", result.SyncSql);
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public void FormatsDialectLiteralsForBinaryMysqlBackslashesAndSqlServerIdentity()
    {
        Assert.Equal("0xDEADBEEF", DataCompareService.FormatSqlLiteral(new byte[] { 0xDE, 0xAD, 0xBE, 0xEF }, DatabaseKind.SqlServer));
        Assert.Equal("decode('DEADBEEF', 'hex')", DataCompareService.FormatSqlLiteral(new byte[] { 0xDE, 0xAD, 0xBE, 0xEF }, DatabaseKind.Postgres));
        Assert.Equal("X'DEADBEEF'", DataCompareService.FormatSqlLiteral(new byte[] { 0xDE, 0xAD, 0xBE, 0xEF }, DatabaseKind.MySql));
        Assert.Equal("X'DEADBEEF'", DataCompareService.FormatSqlLiteral(new byte[] { 0xDE, 0xAD, 0xBE, 0xEF }, DatabaseKind.Firebird));

        // MySQL strings containing backslashes use mode-independent hex CONVERT
        var mysqlPath = DataCompareService.FormatSqlLiteral(@"C:\temp\new", DatabaseKind.MySql);
        Assert.StartsWith("CONVERT(X'", mysqlPath);
        Assert.EndsWith("' USING utf8mb4)", mysqlPath);
        Assert.Equal("'plain'", DataCompareService.FormatSqlLiteral("plain", DatabaseKind.MySql));

        // SQL Server IDENTITY detection
        var sqlServerTable = new SchemaTableInfo("dbo", "orders", "TABLE",
            [
                new SchemaColumnInfo("id", "int", false, true, true, null),
                new SchemaColumnInfo("label", "nvarchar", true, false, false, null),
            ], []);
        Assert.True(DataCompareService.NeedsSqlServerIdentityInsert(DatabaseKind.SqlServer, sqlServerTable, ["id", "label"]));
        Assert.False(DataCompareService.NeedsSqlServerIdentityInsert(DatabaseKind.Sqlite, sqlServerTable, ["id", "label"]));
    }

    private static (ProjectService Projects, QueryExecutionService Queries, DataCompareService Compare,
        ProjectManifest Project, ConnectionConfig Src, ConnectionConfig Tgt, string SrcPath, string TgtPath)
        CreateHarness(DirectoryInfo directory)
    {
        var db = new AppDatabase(new VaultService(null), directory.FullName);
        var projects = new ProjectService(db);
        var project = projects.CreateProject(new CreateProjectRequest("DataCompare", Path.Combine(directory.FullName, "project")));
        var srcPath = Path.Combine(directory.FullName, "source.sqlite");
        var tgtPath = Path.Combine(directory.FullName, "target.sqlite");

        var srcConn = projects.UpsertConnection(project.Id, new(new ConnectionConfig
        {
            Id = "", Name = "Source", Kind = DatabaseKind.Sqlite, FilePath = srcPath
        }));
        var tgtConn = projects.UpsertConnection(project.Id, new(new ConnectionConfig
        {
            Id = "", Name = "Target", Kind = DatabaseKind.Sqlite, FilePath = tgtPath
        }));

        var tunnels = new SshTunnelManager(db);
        var queries = new QueryExecutionService(projects, db, new ProviderRegistry([new SqliteProvider()]), tunnels, new GridEditEngine());
        var compare = new DataCompareService(projects, queries);
        return (projects, queries, compare, project, srcConn, tgtConn, srcPath, tgtPath);
    }

    private static async Task Exec(string path, string sql)
    {
        await using var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ConnectionString);
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        await cmd.ExecuteNonQueryAsync();
    }
}
