using System.Data.Common;
using DbExplorer.Engine.Models;
using Microsoft.Data.SqlClient;

namespace DbExplorer.Engine.Providers;

public sealed class SqlServerProvider : IDatabaseProvider
{
    public DatabaseKind Kind => DatabaseKind.SqlServer;
    public int DefaultPort => 1433;
    // Standalone SQL Server & LocalDB do not enforce session-level READ ONLY transactions on writable logins
    public bool SupportsDatabaseEnforcedReadOnly => false;

    public Task<DbTransaction> BeginReadOnlyTransactionAsync(DbConnection connection, CancellationToken ct)
        => throw new NotSupportedException("Database-enforced read-only sampling is disabled for SQL Server on writable connections.");

    public DbConnection CreateConnection(ConnectionConfig config, string? password, string? hostOverride, int? portOverride, string? databaseOverride = null)
    {
        var host = hostOverride ?? config.Host ?? "(localdb)\\MSSQLLocalDB";
        var isLocalDbOrNamedPipe = host.StartsWith("(localdb)", StringComparison.OrdinalIgnoreCase)
                                   || host.StartsWith("np:", StringComparison.OrdinalIgnoreCase)
                                   || host.Contains('\\');

        var dataSource = (!isLocalDbOrNamedPipe && (portOverride ?? config.Port) is int port and > 0)
            ? $"{host},{port}"
            : host;

        var builder = new SqlConnectionStringBuilder
        {
            DataSource = dataSource,
            InitialCatalog = databaseOverride ?? config.Database ?? string.Empty,
            Encrypt = config.Encrypt,
            TrustServerCertificate = config.TrustServerCertificate,
            ConnectTimeout = 15
        };

        switch (config.SqlServerAuthMode)
        {
            case SqlServerAuthMode.WindowsIntegrated:
                builder.IntegratedSecurity = true;
                break;
            case SqlServerAuthMode.AzureActiveDirectoryInteractive:
                builder.Authentication = SqlAuthenticationMethod.ActiveDirectoryInteractive;
                if (!string.IsNullOrWhiteSpace(config.Username)) builder.UserID = config.Username;
                break;
            case SqlServerAuthMode.AzureActiveDirectoryDefault:
                builder.Authentication = SqlAuthenticationMethod.ActiveDirectoryDefault;
                break;
            default:
                if (!string.IsNullOrWhiteSpace(config.Username))
                {
                    builder.UserID = config.Username;
                    builder.Password = password ?? string.Empty;
                }
                else
                {
                    builder.IntegratedSecurity = true;
                }
                break;
        }

        return new SqlConnection(builder.ConnectionString);
    }

    public async Task<List<string>> ListDatabasesAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct)
    {
        var list = new List<string>();
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = "SELECT name FROM sys.databases WHERE state = 0 ORDER BY name;";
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
                SELECT TABLE_SCHEMA, TABLE_NAME,
                       CASE WHEN TABLE_TYPE = 'VIEW' THEN 'VIEW' ELSE 'TABLE' END AS OBJ_TYPE
                FROM INFORMATION_SCHEMA.TABLES
                ORDER BY TABLE_SCHEMA, TABLE_NAME;
                """;
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var key = (reader.GetString(0), reader.GetString(1));
                tableMap[key] = new SchemaTableInfo(key.Item1, key.Item2, reader.GetString(2), [], []);
            }
        }

        var pkSet = new HashSet<(string Schema, string Table, string Column)>();
        await using (var pkCmd = connection.CreateCommand())
        {
            pkCmd.CommandText = """
                SELECT ku.TABLE_SCHEMA, ku.TABLE_NAME, ku.COLUMN_NAME
                FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
                JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku
                  ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = ku.TABLE_SCHEMA
                WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY';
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
                SELECT c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE,
                       CASE WHEN c.IS_NULLABLE = 'YES' THEN 1 ELSE 0 END AS IS_NULL,
                       c.COLUMN_DEFAULT,
                       COLUMNPROPERTY(OBJECT_ID(QUOTENAME(c.TABLE_SCHEMA) + '.' + QUOTENAME(c.TABLE_NAME)), c.COLUMN_NAME, 'IsIdentity') AS IS_IDENT
                FROM INFORMATION_SCHEMA.COLUMNS c
                ORDER BY c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION;
                """;
            await using var reader = await colCmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var schema = reader.GetString(0);
                var table = reader.GetString(1);
                if (!tableMap.TryGetValue((schema, table), out var tbl)) continue;

                var colName = reader.GetString(2);
                tbl.Columns.Add(new SchemaColumnInfo(
                    colName,
                    reader.GetString(3),
                    reader.GetInt32(4) == 1,
                    pkSet.Contains((schema, table, colName)),
                    !reader.IsDBNull(6) && reader.GetInt32(6) == 1,
                    reader.IsDBNull(5) ? null : reader.GetString(5)
                ));
            }
        }

        await using (var fkCmd = connection.CreateCommand())
        {
            fkCmd.CommandText = """
                SELECT fk.name,
                       OBJECT_SCHEMA_NAME(fk.parent_object_id), OBJECT_NAME(fk.parent_object_id), cp.name,
                       OBJECT_SCHEMA_NAME(fk.referenced_object_id), OBJECT_NAME(fk.referenced_object_id), cr.name
                FROM sys.foreign_keys fk
                JOIN sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id
                JOIN sys.columns cp ON fkc.parent_object_id = cp.object_id AND fkc.parent_column_id = cp.column_id
                JOIN sys.columns cr ON fkc.referenced_object_id = cr.object_id AND fkc.referenced_column_id = cr.column_id;
                """;
            await using var reader = await fkCmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var key = (reader.GetString(1), reader.GetString(2));
                if (!tableMap.TryGetValue(key, out var tbl)) continue;
                tbl.ForeignKeys.Add(new SchemaForeignKeyInfo(
                    reader.GetString(0),
                    reader.GetString(3),
                    reader.GetString(4),
                    reader.GetString(5),
                    reader.GetString(6)
                ));
            }
        }

        return new DatabaseSchemaResponse(
            config.Id,
            DatabaseKind.SqlServer,
            string.IsNullOrWhiteSpace(connection.Database) ? (config.Database ?? "master") : connection.Database,
            DateTimeOffset.UtcNow,
            tableMap.Values.ToList()
        );
    }

    public string QuoteIdentifier(string identifier) => $"[{identifier.Replace("]", "]]")}]";
    public string ParameterName(int index) => $"@p{index}";
    public string FormatQualifiedTable(string? schema, string table)
        => string.IsNullOrWhiteSpace(schema) ? QuoteIdentifier(table) : $"{QuoteIdentifier(schema)}.{QuoteIdentifier(table)}";
}
