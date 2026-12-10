using System.Data.Common;
using DbExplorer.Engine.Models;
using Npgsql;

namespace DbExplorer.Engine.Providers;

public sealed class PostgresProvider : IDatabaseProvider
{
    public DatabaseKind Kind => DatabaseKind.Postgres;
    public int DefaultPort => 5432;
    public bool SupportsDatabaseEnforcedReadOnly => true;

    public async Task<DbTransaction> BeginReadOnlyTransactionAsync(DbConnection connection, CancellationToken ct)
    {
        var tx = await connection.BeginTransactionAsync(ct);
        try
        {
            await using var cmd = connection.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "SET TRANSACTION READ ONLY;";
            await cmd.ExecuteNonQueryAsync(ct);
            return tx;
        }
        catch
        {
            await tx.DisposeAsync();
            throw;
        }
    }

    public DbConnection CreateConnection(ConnectionConfig config, string? password, string? hostOverride, int? portOverride, string? databaseOverride = null)
    {
        var builder = new NpgsqlConnectionStringBuilder
        {
            Host = hostOverride ?? config.Host ?? "localhost",
            Port = portOverride ?? config.Port ?? DefaultPort,
            Database = databaseOverride ?? config.Database ?? "postgres",
            Username = config.Username ?? "postgres",
            Password = password ?? string.Empty,
            SslMode = config.Encrypt ? SslMode.Prefer : SslMode.Disable,
            Timeout = 15
        };
        return new NpgsqlConnection(builder.ConnectionString);
    }

    public async Task<List<string>> ListDatabasesAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct)
    {
        var list = new List<string>();
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname;";
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            list.Add(reader.GetString(0));
        }
        return list;
    }

    public async Task<DatabaseSchemaResponse> IntrospectSchemaAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct)
    {
        var tableMap = new Dictionary<(string Schema, string Name), SchemaTableInfo>();

        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = """
                SELECT table_schema, table_name,
                       CASE WHEN table_type = 'VIEW' THEN 'VIEW' ELSE 'TABLE' END
                FROM information_schema.tables
                WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
                ORDER BY table_schema, table_name;
                """;
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var key = (reader.GetString(0), reader.GetString(1));
                tableMap[key] = new SchemaTableInfo(key.Item1, key.Item2, reader.GetString(2), [], []);
            }
        }

        var pkSet = new HashSet<(string, string, string)>();
        await using (var pkCmd = connection.CreateCommand())
        {
            pkCmd.CommandText = """
                SELECT ku.table_schema, ku.table_name, ku.column_name
                FROM information_schema.table_constraints tc
                JOIN information_schema.key_column_usage ku
                  ON tc.constraint_name = ku.constraint_name AND tc.table_schema = ku.table_schema
                WHERE tc.constraint_type = 'PRIMARY KEY';
                """;
            await using var reader = await pkCmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                pkSet.Add((reader.GetString(0), reader.GetString(1), reader.GetString(2)));
            }
        }

        await using (var colCmd = connection.CreateCommand())
        {
            colCmd.CommandText = """
                SELECT table_schema, table_name, column_name, data_type,
                       is_nullable = 'YES', column_default,
                       is_identity = 'YES' OR COALESCE(column_default, '') LIKE 'nextval(%'
                FROM information_schema.columns
                WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
                ORDER BY table_schema, table_name, ordinal_position;
                """;
            await using var reader = await colCmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var key = (reader.GetString(0), reader.GetString(1));
                if (!tableMap.TryGetValue(key, out var tbl)) continue;
                var colName = reader.GetString(2);
                tbl.Columns.Add(new SchemaColumnInfo(
                    colName,
                    reader.GetString(3),
                    reader.GetBoolean(4),
                    pkSet.Contains((key.Item1, key.Item2, colName)),
                    reader.GetBoolean(6),
                    reader.IsDBNull(5) ? null : reader.GetString(5)
                ));
            }
        }

        await ForeignKeyMetadata.LoadAsync(connection, tableMap, """
            SELECT c.conname, ns.nspname, t.relname, f.attname, rs.nspname, rt.relname, r.attname
            FROM pg_constraint c
            JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace ns ON ns.oid = t.relnamespace
            JOIN pg_class rt ON rt.oid = c.confrelid JOIN pg_namespace rs ON rs.oid = rt.relnamespace
            CROSS JOIN LATERAL unnest(c.conkey, c.confkey) WITH ORDINALITY AS k(source_att, target_att, position)
            JOIN pg_attribute f ON f.attrelid = t.oid AND f.attnum = k.source_att
            JOIN pg_attribute r ON r.attrelid = rt.oid AND r.attnum = k.target_att
            WHERE c.contype = 'f' ORDER BY ns.nspname, t.relname, c.conname, k.position;
            """, ct);

        return new DatabaseSchemaResponse(
            config.Id,
            DatabaseKind.Postgres,
            string.IsNullOrWhiteSpace(connection.Database) ? (config.Database ?? "postgres") : connection.Database,
            DateTimeOffset.UtcNow,
            tableMap.Values.ToList()
        );
    }

    public string QuoteIdentifier(string identifier) => $"\"{identifier.Replace("\"", "\"\"")}\"";
    public string ParameterName(int index) => $"@p{index}";
    public string FormatQualifiedTable(string? schema, string table)
        => string.IsNullOrWhiteSpace(schema) ? QuoteIdentifier(table) : $"{QuoteIdentifier(schema)}.{QuoteIdentifier(table)}";
}
