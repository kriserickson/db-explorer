using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using DbExplorer.Engine.Services;
using Microsoft.Data.Sqlite;
using Npgsql;

namespace DbExplorer.Engine.Tests;

public sealed class GridEditEngineTests : IDisposable
{
    private readonly string _tempDir;
    private readonly GridEditEngine _engine = new();

    public GridEditEngineTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"dbexp-grid-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        try { if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, true); } catch { }
    }

    [Theory]
    [InlineData(DatabaseKind.Sqlite, "main", "orders", "\"orders\"", "\"total\"")]
    [InlineData(DatabaseKind.Postgres, "sales", "orders", "\"sales\".\"orders\"", "\"total\"")]
    [InlineData(DatabaseKind.SqlServer, "dbo", "orders", "[dbo].[orders]", "[total]")]
    [InlineData(DatabaseKind.MySql, "shop", "orders", "`shop`.`orders`", "`total`")]
    [InlineData(DatabaseKind.Firebird, "default", "ORDERS", "\"ORDERS\"", "\"total\"")]
    public void BuildStatements_QuotesIdentifiersPerDialect(
        DatabaseKind kind, string schema, string table, string expectedTableSql, string expectedColSql)
    {
        IDatabaseProvider provider = kind switch
        {
            DatabaseKind.Sqlite => new SqliteProvider(),
            DatabaseKind.Postgres => new PostgresProvider(),
            DatabaseKind.SqlServer => new SqlServerProvider(),
            DatabaseKind.MySql => new MySqlProvider(),
            DatabaseKind.Firebird => new FirebirdProvider(),
            _ => throw new ArgumentOutOfRangeException(nameof(kind))
        };

        var changeset = new GridChangesetRequest(
            "proj_1", "conn_1", schema, table, ["id"],
            Updates: [new GridRowUpdate(new() { ["id"] = 7 }, new() { ["total"] = 99.5m })],
            Inserts: [new() { ["total"] = 12.25m }],
            Deletes: [new() { ["id"] = 8 }]
        );

        var stmts = _engine.BuildStatements(provider, changeset);
        Assert.Equal(3, stmts.Count);
        Assert.Contains($"UPDATE {expectedTableSql} SET {expectedColSql} = @p0 WHERE", stmts[0].Sql);
        Assert.Contains($"INSERT INTO {expectedTableSql} ({expectedColSql}) VALUES (@p0);", stmts[1].Sql);
        Assert.Contains($"DELETE FROM {expectedTableSql} WHERE", stmts[2].Sql);
    }

    [Fact]
    public void AnalyzeEditability_RejectsDisallowedClausesViewsAndMultiTables()
    {
        var cols = new List<ResultColumnInfo>
        {
            new(0, "id", "INTEGER", "dbo", "orders", "id", true, true, false, true, false),
            new(1, "total", "DECIMAL", "dbo", "orders", "total", false, false, false, false, false),
        };

        var joinReport = _engine.AnalyzeEditability("SELECT o.id, o.total FROM orders o JOIN customers c ON c.id = o.cid", cols, null, DatabaseKind.SqlServer);
        Assert.False(joinReport.Editable);

        var distinctReport = _engine.AnalyzeEditability("SELECT DISTINCT id, total FROM orders", cols, null, DatabaseKind.SqlServer);
        Assert.False(distinctReport.Editable);

        var viewSchema = new DatabaseSchemaResponse("conn_1", DatabaseKind.SqlServer, "app", DateTimeOffset.UtcNow,
        [
            new SchemaTableInfo("dbo", "orders", "VIEW", [], [])
        ]);
        var viewReport = _engine.AnalyzeEditability("SELECT id, total FROM dbo.orders", cols, viewSchema, DatabaseKind.SqlServer);
        Assert.False(viewReport.Editable);
        Assert.Contains("VIEW", viewReport.Reason, StringComparison.OrdinalIgnoreCase);

        var multiTableCols = new List<ResultColumnInfo>
        {
            new(0, "id", "INTEGER", "dbo", "orders", "id", true, true, false, false, false),
            new(1, "name", "TEXT", "dbo", "customers", "name", false, false, false, false, false),
        };
        var multiReport = _engine.AnalyzeEditability("SELECT id, name FROM orders", multiTableCols, null, DatabaseKind.SqlServer);
        Assert.False(multiReport.Editable);
    }

    [Fact]
    public void AnalyzeEditability_KeepsPostgresCtidAndFirebirdDbKeyReadOnly()
    {
        var pgCols = new List<ResultColumnInfo>
        {
            new(0, "ctid", "tid", "public", "logs", "ctid", false, false, false, false, false),
            new(1, "msg", "text", "public", "logs", "msg", false, false, false, false, true),
        };
        var pgReport = _engine.AnalyzeEditability("SELECT ctid, msg FROM public.logs", pgCols, null, DatabaseKind.Postgres);
        Assert.False(pgReport.Editable);

        var fbCols = new List<ResultColumnInfo>
        {
            new(0, "RDB$DB_KEY", "CHAR", "default", "LOGS", "RDB$DB_KEY", false, false, false, false, false),
            new(1, "MSG", "VARCHAR", "default", "LOGS", "MSG", false, false, false, false, true),
        };
        var fbReport = _engine.AnalyzeEditability("SELECT RDB$DB_KEY, MSG FROM LOGS", fbCols, null, DatabaseKind.Firebird);
        Assert.False(fbReport.Editable);
    }

    [Fact]
    public async Task ApplyChangesetAsync_CommitsCrudAndRollsBackMultiRowMutation()
    {
        var dbPath = Path.Combine(_tempDir, "crud.sqlite");
        var provider = new SqliteProvider();
        var config = new ConnectionConfig { Id = "c1", Name = "SQLite", Kind = DatabaseKind.Sqlite, FilePath = dbPath };

        var ct = TestContext.Current.CancellationToken;
        await using var conn = provider.CreateConnection(config, null, null, null);
        await conn.OpenAsync(ct);

        await using (var setup = conn.CreateCommand())
        {
            setup.CommandText = """
                CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, note TEXT);
                INSERT INTO items (id, name, note) VALUES (1, 'alpha', 'a'), (2, 'beta', 'b');
                CREATE TABLE dupes (tag TEXT, label TEXT);
                INSERT INTO dupes VALUES ('same', 'one'), ('same', 'two');
                """;
            await setup.ExecuteNonQueryAsync(ct);
        }

        // Atomic UPDATE + INSERT (with NULL) + DELETE
        var cs = new GridChangesetRequest(
            "p1", "c1", "main", "items", ["id"],
            Updates: [new GridRowUpdate(new() { ["id"] = 1 }, new() { ["note"] = "updated" })],
            Inserts: [new() { ["name"] = "gamma", ["note"] = null }],
            Deletes: [new() { ["id"] = 2 }]
        );

        var applyRes = await _engine.ApplyChangesetAsync(conn, provider, cs, dryRun: false, ct);
        Assert.True(applyRes.Applied);
        Assert.Equal(3, applyRes.AffectedRows);
        Assert.Null(applyRes.Error);

        // Safety abort when a single-row DELETE matches > 1 row
        var unsafeCs = new GridChangesetRequest(
            "p1", "c1", "main", "dupes", ["tag"],
            Updates: [],
            Inserts: [],
            Deletes: [new() { ["tag"] = "same" }]
        );
        var unsafeRes = await _engine.ApplyChangesetAsync(conn, provider, unsafeCs, dryRun: false, ct);
        Assert.False(unsafeRes.Applied);
        Assert.Contains("Safety abort", unsafeRes.Error, StringComparison.OrdinalIgnoreCase);

        // Confirm rollback preserved both rows in `dupes`
        await using var check = conn.CreateCommand();
        check.CommandText = "SELECT COUNT(*) FROM dupes;";
        var count = Convert.ToInt64(await check.ExecuteScalarAsync(ct));
        Assert.Equal(2, count);
    }

    [Fact]
    public void BindStatementParameters_SetsNpgsqlDataTypeNameForJsonColumns()
    {
        var stmt = new GeneratedStatement(
            "UPDATE \"public\".\"events\" SET \"payload\" = @p0, \"meta\" = @p1, \"title\" = @p2 WHERE \"id\" = @p3;",
            new Dictionary<string, object?>
            {
                ["@p0"] = "{\"ok\":true}",
                ["@p1"] = "[1,2]",
                ["@p2"] = "hello",
                ["@p3"] = 1
            });

        var parameterTypes = new Dictionary<string, string>
        {
            ["@p0"] = "jsonb",
            ["@p1"] = "JSON",
            ["@p2"] = "text"
        };

        using var cmd = new NpgsqlCommand();
        GridEditEngine.BindStatementParameters(cmd, stmt, parameterTypes);

        Assert.Equal(4, cmd.Parameters.Count);
        Assert.Equal("jsonb", cmd.Parameters["@p0"].DataTypeName);
        Assert.Equal("json", cmd.Parameters["@p1"].DataTypeName);
        Assert.NotEqual("json", cmd.Parameters["@p2"].DataTypeName);
        Assert.NotEqual("jsonb", cmd.Parameters["@p2"].DataTypeName);
    }

    [Fact]
    public void BuildStatements_PreservesCaseDistinctColumnTypeMetadata()
    {
        var provider = new PostgresProvider();
        var changeset = new GridChangesetRequest(
            "proj_1", "conn_1", "public", "events", ["id"],
            Updates:
            [
                new GridRowUpdate(
                    new() { ["id"] = 1 },
                    new() { ["payload"] = "{\"a\":1}", ["Payload"] = "plain text", ["other"] = "x" }
                )
            ],
            Inserts: [],
            Deletes: [],
            ColumnTypes: new Dictionary<string, string>
            {
                ["id"] = "int4",
                ["payload"] = "jsonb",
                ["Payload"] = "text",
                ["other"] = "text"
            }
        );

        var stmts = _engine.BuildStatements(provider, changeset);
        Assert.Single(stmts);

        var prepared = _engine.BuildPreparedStatements(provider, changeset);
        using var cmd = new NpgsqlCommand();
        GridEditEngine.BindStatementParameters(cmd, prepared[0].Statement, prepared[0].ParameterTypes);

        Assert.Equal("jsonb", cmd.Parameters["@p0"].DataTypeName);
        Assert.NotEqual("jsonb", cmd.Parameters["@p1"].DataTypeName);
        Assert.NotEqual("json", cmd.Parameters["@p1"].DataTypeName);
    }
}
