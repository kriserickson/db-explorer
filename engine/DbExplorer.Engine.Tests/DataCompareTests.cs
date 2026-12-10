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

            using var tunnels = new SshTunnelManager(db);
            var queries = new QueryExecutionService(projects, db, new ProviderRegistry([new SqliteProvider()]), tunnels, new GridEditEngine());
            var compare = new DataCompareService(projects, queries);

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

            // 1. Default primary key match (id)
            var result = await compare.CompareAsync(project.Id, new DataCompareRequest(
                new DataTableEndpoint(srcConn.Id, null, "main", "products"),
                new DataTableEndpoint(tgtConn.Id, null, "main", "products")), default);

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
                CompareColumns: ["price"]), default);

            Assert.Equal(["sku"], custom.KeyColumns);
            Assert.Equal(["price"], custom.ComparedColumns);
            Assert.Equal(2, custom.MatchingRowCount);
            Assert.Equal(0, custom.DifferentRowCount);
            Assert.Equal(1, custom.MissingInTargetCount);
            Assert.Equal(1, custom.OnlyInTargetCount);

            // 3. Rejects comparing a table to itself
            await Assert.ThrowsAsync<ArgumentException>(() => compare.CompareAsync(project.Id, new DataCompareRequest(
                new DataTableEndpoint(srcConn.Id, null, "main", "products"),
                new DataTableEndpoint(srcConn.Id, null, "main", "products")), default));

            // 4. Target table remains untouched
            var check = await queries.ExecuteAsync(new(project.Id, tgtConn.Id, "SELECT COUNT(*) FROM products;"), default);
            Assert.Equal(3L, Convert.ToInt64(check.Rows[0][0]));
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            directory.Delete(recursive: true);
        }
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
