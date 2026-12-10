using System.Data.Common;
using DbExplorer.Engine.Models;
using FirebirdSql.Data.FirebirdClient;

namespace DbExplorer.Engine.Providers;

public sealed class FirebirdProvider : IDatabaseProvider
{
    public DatabaseKind Kind => DatabaseKind.Firebird;
    public int DefaultPort => 3050;
    public bool SupportsDatabaseEnforcedReadOnly => true;

    public Task<DbTransaction> BeginReadOnlyTransactionAsync(DbConnection connection, CancellationToken ct)
    {
        if (connection is FbConnection fbConn)
        {
            var tx = fbConn.BeginTransaction(new FbTransactionOptions
            {
                TransactionBehavior = FbTransactionBehavior.Read | FbTransactionBehavior.ReadCommitted | FbTransactionBehavior.RecVersion
            });
            return Task.FromResult<DbTransaction>(tx);
        }
        throw new NotSupportedException("Expected FbConnection for read-only Firebird transaction.");
    }

    public DbConnection CreateConnection(ConnectionConfig config, string? password, string? hostOverride, int? portOverride, string? databaseOverride = null)
    {
        var builder = new FbConnectionStringBuilder
        {
            DataSource = hostOverride ?? config.Host ?? "localhost",
            Port = portOverride ?? config.Port ?? DefaultPort,
            Database = config.FilePath ?? databaseOverride ?? config.Database ?? string.Empty,
            UserID = config.Username ?? "SYSDBA",
            Password = password ?? "masterkey",
            Dialect = 3,
            Charset = "UTF8",
            ConnectionTimeout = 15
        };
        return new FbConnection(builder.ConnectionString);
    }

    public Task<List<string>> ListDatabasesAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct)
    {
        var name = Path.GetFileName(config.FilePath ?? config.Database ?? "firebird");
        return Task.FromResult(new List<string> { name });
    }

    public async Task<DatabaseSchemaResponse> IntrospectSchemaAsync(DbConnection connection, ConnectionConfig config, CancellationToken ct)
    {
        var tableMap = new Dictionary<string, SchemaTableInfo>(StringComparer.OrdinalIgnoreCase);

        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = """
                SELECT TRIM(RDB$RELATION_NAME),
                       CASE WHEN RDB$VIEW_BLR IS NOT NULL THEN 'VIEW' ELSE 'TABLE' END
                FROM RDB$RELATIONS
                WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0
                ORDER BY RDB$RELATION_NAME
                """;
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var name = reader.GetString(0);
                tableMap[name] = new SchemaTableInfo("default", name, reader.GetString(1), [], []);
            }
        }

        var pkSet = new HashSet<(string Table, string Column)>();
        await using (var pkCmd = connection.CreateCommand())
        {
            pkCmd.CommandText = """
                SELECT TRIM(rc.RDB$RELATION_NAME), TRIM(sg.RDB$FIELD_NAME)
                FROM RDB$RELATION_CONSTRAINTS rc
                JOIN RDB$INDEX_SEGMENTS sg ON rc.RDB$INDEX_NAME = sg.RDB$INDEX_NAME
                WHERE rc.RDB$CONSTRAINT_TYPE = 'PRIMARY KEY'
                """;
            await using var reader = await pkCmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                pkSet.Add((reader.GetString(0), reader.GetString(1)));
            }
        }

        await using (var colCmd = connection.CreateCommand())
        {
            colCmd.CommandText = """
                SELECT TRIM(rf.RDB$RELATION_NAME),
                       TRIM(rf.RDB$FIELD_NAME),
                       f.RDB$FIELD_TYPE,
                       COALESCE(rf.RDB$NULL_FLAG, 0)
                FROM RDB$RELATION_FIELDS rf
                JOIN RDB$FIELDS f ON rf.RDB$FIELD_SOURCE = f.RDB$FIELD_NAME
                JOIN RDB$RELATIONS r ON rf.RDB$RELATION_NAME = r.RDB$RELATION_NAME
                WHERE COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0
                ORDER BY rf.RDB$RELATION_NAME, rf.RDB$FIELD_POSITION
                """;
            await using var reader = await colCmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var table = reader.GetString(0);
                if (!tableMap.TryGetValue(table, out var tbl)) continue;
                var colName = reader.GetString(1);
                var fbType = MapFirebirdType(Convert.ToInt32(reader.GetValue(2)));
                var isNotNull = Convert.ToInt32(reader.GetValue(3)) == 1;
                tbl.Columns.Add(new SchemaColumnInfo(
                    colName,
                    fbType,
                    !isNotNull,
                    pkSet.Contains((table, colName)),
                    false,
                    null
                ));
            }
        }

        await ForeignKeyMetadata.LoadAsync(connection, tableMap.Values.ToDictionary(t => (t.Schema, t.Name)), """
            SELECT TRIM(rc.RDB$CONSTRAINT_NAME), 'default', TRIM(rc.RDB$RELATION_NAME), TRIM(s.RDB$FIELD_NAME),
                   'default', TRIM(ref_key.RDB$RELATION_NAME), TRIM(ts.RDB$FIELD_NAME)
            FROM RDB$RELATION_CONSTRAINTS rc
            JOIN RDB$INDEX_SEGMENTS s ON s.RDB$INDEX_NAME = rc.RDB$INDEX_NAME
            JOIN RDB$REF_CONSTRAINTS links ON links.RDB$CONSTRAINT_NAME = rc.RDB$CONSTRAINT_NAME
            JOIN RDB$RELATION_CONSTRAINTS ref_key ON ref_key.RDB$CONSTRAINT_NAME = links.RDB$CONST_NAME_UQ
            JOIN RDB$INDEX_SEGMENTS ts ON ts.RDB$INDEX_NAME = ref_key.RDB$INDEX_NAME AND ts.RDB$FIELD_POSITION = s.RDB$FIELD_POSITION
            WHERE rc.RDB$CONSTRAINT_TYPE = 'FOREIGN KEY'
            ORDER BY rc.RDB$RELATION_NAME, rc.RDB$CONSTRAINT_NAME, s.RDB$FIELD_POSITION;
            """, ct);

        return new DatabaseSchemaResponse(
            config.Id,
            DatabaseKind.Firebird,
            Path.GetFileName(config.FilePath ?? config.Database ?? "firebird"),
            DateTimeOffset.UtcNow,
            tableMap.Values.ToList()
        );
    }

    internal static string MapFirebirdType(int fieldType) => fieldType switch
    {
        7 => "SMALLINT",
        8 => "INTEGER",
        10 => "FLOAT",
        12 => "DATE",
        13 => "TIME",
        14 => "CHAR",
        16 => "BIGINT",
        27 => "DOUBLE PRECISION",
        35 => "TIMESTAMP",
        37 => "VARCHAR",
        261 => "BLOB",
        _ => $"FB_TYPE_{fieldType}"
    };

    public string QuoteIdentifier(string identifier) => $"\"{identifier.Replace("\"", "\"\"")}\"";
    public string ParameterName(int index) => $"@p{index}";
    public string FormatQualifiedTable(string? schema, string table) => QuoteIdentifier(table);
}
