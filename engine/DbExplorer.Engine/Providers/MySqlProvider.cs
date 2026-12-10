using System.Data.Common;
using DbExplorer.Engine.Models;
using MySqlConnector;

namespace DbExplorer.Engine.Providers;

public sealed class MySqlProvider : IDatabaseProvider
{
    public DatabaseKind Kind => DatabaseKind.MySql;
    public int DefaultPort => 3306;
    public bool SupportsDatabaseEnforcedReadOnly => true;

    public async Task<DbTransaction> BeginReadOnlyTransactionAsync(DbConnection connection, CancellationToken ct)
    {
        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = "SET TRANSACTION READ ONLY;";
            await cmd.ExecuteNonQueryAsync(ct);
        }
        return await connection.BeginTransactionAsync(ct);
    }

    public DbConnection CreateConnection(ConnectionConfig config, string? password, string? hostOverride, int? portOverride, string? databaseOverride = null)
    {
        var builder = new MySqlConnectionStringBuilder
        {
            Server = hostOverride ?? config.Host ?? "localhost",
            Port = (uint)(portOverride ?? config.Port ?? DefaultPort),
            Database = databaseOverride ?? config.Database ?? string.Empty,
            UserID = config.Username ?? "root",
            Password = password ?? string.Empty,
            SslMode = config.Encrypt ? MySqlSslMode.Preferred : MySqlSslMode.None,
            AllowUserVariables = true,
            ConnectionTimeout = 15
        };
        return new MySqlConnection(builder.ConnectionString);
    }

    public async Task<List<string>> ListDatabasesAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct)
    {
        var list = new List<string>();
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = "SHOW DATABASES;";
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            var db = reader.GetString(0);
            if (!string.IsNullOrWhiteSpace(db))
            {
                list.Add(db);
            }
        }
        list.Sort(StringComparer.OrdinalIgnoreCase);
        return list;
    }

    public async Task<DatabaseSchemaResponse> IntrospectSchemaAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct)
    {
        var tableMap = new Dictionary<(string Schema, string Name), SchemaTableInfo>();
        var dbName = string.IsNullOrWhiteSpace(connection.Database) ? (config.Database ?? string.Empty) : connection.Database;

        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = """
                SELECT TABLE_SCHEMA, TABLE_NAME,
                       CASE WHEN TABLE_TYPE LIKE '%VIEW%' THEN 'VIEW' ELSE 'TABLE' END
                FROM INFORMATION_SCHEMA.TABLES
                WHERE LOWER(TABLE_SCHEMA) = LOWER(DATABASE())
                ORDER BY TABLE_NAME;
                """;
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var key = (reader.GetString(0), reader.GetString(1));
                tableMap[key] = new SchemaTableInfo(key.Item1, key.Item2, reader.GetString(2), [], []);
            }
        }

        await using (var colCmd = connection.CreateCommand())
        {
            colCmd.CommandText = """
                SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE,
                       IS_NULLABLE = 'YES', COLUMN_KEY = 'PRI', EXTRA LIKE '%auto_increment%', COLUMN_DEFAULT
                FROM INFORMATION_SCHEMA.COLUMNS
                WHERE LOWER(TABLE_SCHEMA) = LOWER(DATABASE())
                ORDER BY TABLE_NAME, ORDINAL_POSITION;
                """;
            await using var reader = await colCmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var key = (reader.GetString(0), reader.GetString(1));
                if (!tableMap.TryGetValue(key, out var tbl)) continue;
                tbl.Columns.Add(new SchemaColumnInfo(
                    reader.GetString(2),
                    reader.GetString(3),
                    Convert.ToInt32(reader.GetValue(4)) == 1,
                    Convert.ToInt32(reader.GetValue(5)) == 1,
                    Convert.ToInt32(reader.GetValue(6)) == 1,
                    reader.IsDBNull(7) ? null : reader.GetValue(7)?.ToString()
                ));
            }
        }

        await ForeignKeyMetadata.LoadAsync(connection, tableMap, """
            SELECT CONSTRAINT_NAME, TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME,
                   REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
            FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
            WHERE LOWER(TABLE_SCHEMA) = LOWER(DATABASE()) AND REFERENCED_TABLE_NAME IS NOT NULL
            ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION;
            """, ct);

        return new DatabaseSchemaResponse(
            config.Id,
            DatabaseKind.MySql,
            dbName,
            DateTimeOffset.UtcNow,
            tableMap.Values.ToList()
        );
    }

    public string QuoteIdentifier(string identifier) => $"`{identifier.Replace("`", "``")}`";
    public string ParameterName(int index) => $"@p{index}";
    public string FormatQualifiedTable(string? schema, string table)
        => string.IsNullOrWhiteSpace(schema) ? QuoteIdentifier(table) : $"{QuoteIdentifier(schema)}.{QuoteIdentifier(table)}";
}
