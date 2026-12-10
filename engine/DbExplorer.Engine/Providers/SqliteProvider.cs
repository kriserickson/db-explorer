using System.Data.Common;
using DbExplorer.Engine.Models;
using Microsoft.Data.Sqlite;

namespace DbExplorer.Engine.Providers;

public sealed class SqliteProvider : IDatabaseProvider
{
    public DatabaseKind Kind => DatabaseKind.Sqlite;
    public int DefaultPort => 0;
    public bool SupportsDatabaseEnforcedReadOnly => true;

    public DbConnection CreateConnection(ConnectionConfig config, string? password, string? hostOverride, int? portOverride, string? databaseOverride = null)
    {
        var path = config.FilePath ?? databaseOverride ?? config.Database ?? ":memory:";
        var builder = new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = SqliteOpenMode.ReadWriteCreate
        };
        return new SqliteConnection(builder.ToString());
    }

    public DbConnection CreateReadOnlyConnection(ConnectionConfig config, string? password, string? hostOverride, int? portOverride, string? databaseOverride = null)
    {
        var path = config.FilePath ?? databaseOverride ?? config.Database ?? ":memory:";
        var builder = new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = path == ":memory:" ? SqliteOpenMode.Memory : SqliteOpenMode.ReadOnly
        };
        return new SqliteConnection(builder.ToString());
    }

    public async Task<DbTransaction> BeginReadOnlyTransactionAsync(DbConnection connection, CancellationToken ct)
    {
        await using (var pragma = connection.CreateCommand())
        {
            pragma.CommandText = "PRAGMA query_only = ON;";
            await pragma.ExecuteNonQueryAsync(ct);
        }
        // Microsoft.Data.Sqlite defaults BeginTransactionAsync() to BEGIN IMMEDIATE, which acquires a write lock
        // and fails on SqliteOpenMode.ReadOnly / query_only connections. Use deferred: true (BEGIN DEFERRED).
        if (connection is SqliteConnection sqliteConn)
        {
            return sqliteConn.BeginTransaction(deferred: true);
        }
        return await connection.BeginTransactionAsync(ct);
    }

    public async Task<List<string>> ListDatabasesAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct)
    {
        var list = new List<string>();
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = "PRAGMA database_list;";
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            list.Add(reader.GetString(1));
        }
        return list.Count > 0 ? list : ["main"];
    }

    public async Task<DatabaseSchemaResponse> IntrospectSchemaAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct)
    {
        var objects = new List<SchemaTableInfo>();
        var tableRows = new List<(string Name, string Type, bool HasRowId)>();

        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = """
                SELECT name, UPPER(type), COALESCE(sql, '')
                FROM sqlite_master
                WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
                ORDER BY type, name;
                """;
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var name = reader.GetString(0);
                var type = reader.GetString(1);
                var ddl = reader.GetString(2);
                var hasRowId = type == "TABLE" && !System.Text.RegularExpressions.Regex.IsMatch(ddl, @"\bWITHOUT\s+ROWID\b", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
                tableRows.Add((name, type, hasRowId));
            }
        }

        var primaryColumns = new Dictionary<string, Dictionary<int, string>>(StringComparer.OrdinalIgnoreCase);
        var implicitReferences = new List<(List<SchemaForeignKeyInfo> Keys, string Name, string Column, string RefTable, int Position)>();
        foreach (var (name, objType, hasRowId) in tableRows)
        {
            var columns = new List<SchemaColumnInfo>();
            var fks = new List<SchemaForeignKeyInfo>();
            var keys = primaryColumns[name] = new();

            await using (var colCmd = connection.CreateCommand())
            {
                colCmd.CommandText = $"PRAGMA table_info({QuoteIdentifier(name)});";
                await using var reader = await colCmd.ExecuteReaderAsync(ct);
                while (await reader.ReadAsync(ct))
                {
                    var colName = reader.GetString(1);
                    var dataType = reader.IsDBNull(2) ? "TEXT" : reader.GetString(2);
                    var notNull = reader.GetInt32(3) != 0;
                    var defaultVal = reader.IsDBNull(4) ? null : reader.GetValue(4)?.ToString();
                    var keyPosition = reader.GetInt32(5);
                    var pk = keyPosition > 0;
                    if (pk) keys.Add(keyPosition, colName);
                    var isAutoInc = pk && dataType.Equals("INTEGER", StringComparison.OrdinalIgnoreCase);

                    columns.Add(new SchemaColumnInfo(colName, dataType, !notNull && !pk, pk, isAutoInc, defaultVal));
                }
            }

            if (objType == "TABLE")
            {
                await using var fkCmd = connection.CreateCommand();
                fkCmd.CommandText = $"PRAGMA foreign_key_list({QuoteIdentifier(name)});";
                await using var reader = await fkCmd.ExecuteReaderAsync(ct);
                while (await reader.ReadAsync(ct))
                {
                    var id = reader.GetInt32(0);
                    var refTable = reader.GetString(2);
                    var fromCol = reader.GetString(3);
                    var keyName = $"fk_{name}_{id}";
                    if (reader.IsDBNull(4))
                        implicitReferences.Add((fks, keyName, fromCol, refTable, reader.GetInt32(1) + 1));
                    else fks.Add(new SchemaForeignKeyInfo(keyName, fromCol, "main", refTable, reader.GetString(4)));
                }
            }

            objects.Add(new SchemaTableInfo("main", name, objType, columns, fks, hasRowId));
        }

        foreach (var fk in implicitReferences)
        {
            if (primaryColumns.TryGetValue(fk.RefTable, out var keys) && keys.TryGetValue(fk.Position, out var column))
                fk.Keys.Add(new(fk.Name, fk.Column, "main", fk.RefTable, column));
        }

        return new DatabaseSchemaResponse(
            config.Id,
            DatabaseKind.Sqlite,
            Path.GetFileName(config.FilePath ?? config.Database ?? "sqlite"),
            DateTimeOffset.UtcNow,
            objects
        );
    }

    public string QuoteIdentifier(string identifier) => $"\"{identifier.Replace("\"", "\"\"")}\"";
    public string ParameterName(int index) => $"@p{index}";
    public string FormatQualifiedTable(string? schema, string table) => QuoteIdentifier(table);
}
