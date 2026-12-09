
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using DbExplorer.Engine.Services;
using Microsoft.Data.Sqlite;

namespace DbExplorer.Engine.Tests;

public sealed class DatabaseActionsTests
{
    [Fact]
    public async Task SqliteScriptsChangesAndRestoresAnOnlineBackup()
    {
        var directory = Directory.CreateTempSubdirectory("dbexplorer-actions-");
        try
        {
            var db = new AppDatabase(new VaultService(null), directory.FullName);
            var projects = new ProjectService(db);
            var project = projects.CreateProject(new CreateProjectRequest("Actions", Path.Combine(directory.FullName, "project")));
            var databasePath = Path.Combine(directory.FullName, "source.sqlite");
            var archivePath = Path.Combine(directory.FullName, "backup.sqlite");
            var config = projects.UpsertConnection(project.Id, new(new ConnectionConfig
            {
                Id = "", Name = "SQLite", Kind = DatabaseKind.Sqlite, FilePath = databasePath
            }));
            using var tunnels = new SshTunnelManager(db);
            var queries = new QueryExecutionService(projects, db, new ProviderRegistry([new SqliteProvider()]), tunnels, new GridEditEngine());
            var objects = new DatabaseObjectService(projects, queries);
            var transfer = new DatabaseTransferService(projects, queries);

            await using var writer = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = databasePath, Pooling = false }.ConnectionString);
            await writer.OpenAsync();
            await using (var command = writer.CreateCommand())
            {
                command.CommandText = """
                    PRAGMA journal_mode=WAL;
                    CREATE TABLE "items" ("id" INTEGER PRIMARY KEY, "name" TEXT DEFAULT 'item');
                    CREATE INDEX "items_name" ON "items"("name");
                    INSERT INTO "items" (id) VALUES (7);
                    """;
                await command.ExecuteNonQueryAsync();
            }

            var ddl = await objects.GetDdlAsync(project.Id, config.Id, new(null, "main", "items"), default);
            Assert.Contains("CREATE TABLE", ddl);
            Assert.Contains("TEXT DEFAULT 'item'", ddl);
            Assert.Contains("CREATE INDEX \"items_name\"", ddl);
            await queries.GetSchemaAsync(project.Id, config.Id, false, default);
            await transfer.TransferAsync(project.Id, config.Id, new(null, "export", archivePath, null), default);
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                transfer.TransferAsync(project.Id, config.Id, new(null, "export", databasePath, null), default));

            var rootPath = Path.GetPathRoot(databasePath)!;
            await Assert.ThrowsAsync<ArgumentException>(() =>
                transfer.TransferAsync(project.Id, config.Id, new(null, "export", rootPath, null), default));
            var memory = projects.UpsertConnection(project.Id, new(new ConnectionConfig
            {
                Id = "", Name = "In memory", Kind = DatabaseKind.Sqlite, FilePath = ":MEMORY:"
            }));
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                transfer.TransferAsync(project.Id, memory.Id, new(null, "export", archivePath, null), default));

            await using (var transaction = writer.BeginTransaction())
            {
                using var cancel = new CancellationTokenSource();
                var blocked = transfer.TransferAsync(project.Id, config.Id, new(null, "import", archivePath, null), cancel.Token);
                await Task.Delay(100);
                Assert.False(blocked.IsCompleted);
                cancel.Cancel();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => blocked.WaitAsync(TimeSpan.FromSeconds(5)));
                await transaction.RollbackAsync();
            }

            await objects.ChangeAsync(project.Id, config.Id, new(null, "main", "items", "TABLE", "rename", "items \"renamed\""), default);
            var renamed = await queries.GetSchemaAsync(project.Id, config.Id, false, default);
            Assert.Contains(renamed.Objects, entry => entry.Name == "items \"renamed\"");
            await objects.ChangeAsync(project.Id, config.Id, new(null, "main", "items \"renamed\"", "TABLE", "drop", null), default);
            Assert.Empty((await queries.GetSchemaAsync(project.Id, config.Id, false, default)).Objects);

            await transfer.TransferAsync(project.Id, config.Id, new(null, "import", archivePath, null), default);
            Assert.Contains((await queries.GetSchemaAsync(project.Id, config.Id, false, default)).Objects, entry => entry.Name == "items");
            var result = await queries.ExecuteAsync(new(project.Id, config.Id, "SELECT name FROM items WHERE id = 7;"), default);
            Assert.Null(result.Error);
            Assert.Equal("item", Assert.Single(Assert.Single(result.Rows)));
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            directory.Delete(recursive: true);
        }
    }
}
