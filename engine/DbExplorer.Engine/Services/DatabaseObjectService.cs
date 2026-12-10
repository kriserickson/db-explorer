
using System.Data.Common;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using Microsoft.Data.SqlClient;
using Microsoft.SqlServer.Management.Common;
using Microsoft.SqlServer.Management.Smo;

namespace DbExplorer.Engine.Services;

public sealed record DatabaseObjectRequest(string? Database, string Schema, string Name);
public sealed record ChangeDatabaseObjectRequest(
    string? Database, string Schema, string Name, string ObjectType, string Operation, string? NewName);

public sealed class DatabaseObjectService(ProjectService projects, QueryExecutionService queries)
{
    public async Task<string> GetDdlAsync(string projectId, string connectionId, DatabaseObjectRequest request, CancellationToken ct)
    {
        var (project, config) = GetTarget(projectId, connectionId);
        var (connection, provider, tunnel) = await queries.OpenConnectionAsync(project, config, ct, request.Database);
        using (tunnel)
        await using (connection)
            return await GetDdlAsync(connection, provider, request, ct);
    }

    internal static async Task<string> GetDdlAsync(DbConnection connection, IDatabaseProvider provider, DatabaseObjectRequest request, CancellationToken ct)
        => provider.Kind switch
        {
            DatabaseKind.Sqlite => await SqliteDdl(connection, request, ct),
            DatabaseKind.MySql => await MySqlDdl(connection, provider.FormatQualifiedTable(request.Schema, request.Name), ct),
            DatabaseKind.Postgres => await PostgresDdl(connection, provider, request, ct),
            DatabaseKind.SqlServer => await Task.Run(() => SqlServerDdl((SqlConnection)connection, request, ct), ct),
            DatabaseKind.Firebird => await FirebirdDdl(connection, provider, request, ct),
            _ => throw new NotSupportedException("DDL scripting is unavailable for this provider.")
        };

    public async Task ChangeAsync(string projectId, string connectionId, ChangeDatabaseObjectRequest request, CancellationToken ct)
    {
        var (project, config) = GetTarget(projectId, connectionId);
        ConnectionSafeguards.RequireWritable(config);
        if (request.Operation is not ("rename" or "drop") || request.ObjectType is not ("TABLE" or "VIEW"))
            throw new ArgumentException("Invalid object operation.");
        if (request.Operation == "rename" && (request.ObjectType != "TABLE" || string.IsNullOrWhiteSpace(request.NewName)))
            throw new ArgumentException("Enter a new table name.");

        var (connection, provider, tunnel) = await queries.OpenConnectionAsync(project, config, ct, request.Database);
        using (tunnel)
        await using (connection)
        await using (var command = connection.CreateCommand())
        {
            var target = provider.FormatQualifiedTable(request.Schema, request.Name);
            if (request.Operation == "drop")
            {
                command.CommandText = $"DROP {request.ObjectType} {target};";
            }
            else if (config.Kind == DatabaseKind.SqlServer)
            {
                if (request.NewName!.Length > 128) throw new ArgumentException("SQL Server table names may contain at most 128 characters.");
                command.CommandText = "EXEC sys.sp_rename @objname = @old, @newname = @name, @objtype = N'OBJECT';";
                AddParameter(command, "@old", target);
                AddParameter(command, "@name", request.NewName);
            }
            else if (config.Kind == DatabaseKind.Firebird)
            {
                throw new NotSupportedException("Firebird does not support renaming a table in place.");
            }
            else
            {
                var newName = config.Kind == DatabaseKind.MySql
                    ? provider.FormatQualifiedTable(request.Schema, request.NewName!)
                    : provider.QuoteIdentifier(request.NewName!);
                command.CommandText = $"ALTER TABLE {target} RENAME TO {newName};";
            }

            await command.ExecuteNonQueryAsync(ct);
        }
        queries.InvalidateSchema(config, request.Database);
    }

    private (ProjectManifest Project, ConnectionConfig Config) GetTarget(string projectId, string connectionId)
    {
        var project = projects.GetProject(projectId);
        var config = project.Connections.FirstOrDefault(c => c.Id == connectionId)
            ?? throw new KeyNotFoundException("The database connection no longer exists.");
        return (project, config);
    }

    private static void AddParameter(DbCommand command, string name, string value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value;
        command.Parameters.Add(parameter);
    }

    private static async Task<string> SqliteDdl(DbConnection connection, DatabaseObjectRequest request, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT sql FROM sqlite_schema
            WHERE (name = @name AND type IN ('table', 'view') OR tbl_name = @name AND type IN ('index', 'trigger'))
              AND sql IS NOT NULL
            ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name;
            """;
        AddParameter(command, "@name", request.Name);
        var statements = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) statements.Add(Terminate(reader.GetString(0)));
        return statements.Count > 0 ? string.Join("\n\n", statements) : throw new KeyNotFoundException("Object definition was not found.");
    }

    private static async Task<string> MySqlDdl(DbConnection connection, string qualified, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = $"SHOW CREATE TABLE {qualified};";
        await using var reader = await command.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct)) throw new KeyNotFoundException("Object definition was not found.");
        return Terminate(reader.GetString(1));
    }

    private static string SqlServerDdl(SqlConnection connection, DatabaseObjectRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var server = new Server(new ServerConnection(connection) { StatementTimeout = 15 });
        var database = server.Databases[connection.Database] ?? throw new KeyNotFoundException("Database metadata is unavailable.");
        ct.ThrowIfCancellationRequested();
        TableViewTableTypeBase? target = database.Tables[request.Name, request.Schema];
        target ??= database.Views[request.Name, request.Schema];
        if (target is null) throw new KeyNotFoundException("Object definition was not found.");

        var options = new ScriptingOptions(target)
        {
            SchemaQualify = true,
            DriAll = true,
            Indexes = true,
            Triggers = true,
            Permissions = false
        };
        ct.ThrowIfCancellationRequested();
        var script = target.Script(options);
        ct.ThrowIfCancellationRequested();
        return string.Join("\n\nGO\n\n", script.Cast<string>());
    }

    private static async Task<string> PostgresDdl(DbConnection connection, IDatabaseProvider provider,
        DatabaseObjectRequest request, CancellationToken ct)
    {
        var name = provider.FormatQualifiedTable(request.Schema, request.Name);
        await using var command = connection.CreateCommand();
        AddParameter(command, "@schema", request.Schema);
        AddParameter(command, "@name", request.Name);
        command.CommandText = """
            SELECT c.oid, c.relkind::text, c.relpersistence::text, c.relispartition,
                   CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid) END,
                   CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END,
                   EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = c.oid)
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = @schema AND c.relname = @name;
            """;
        uint oid;
        string kind, persistence;
        string? partitionKey;
        await using (var reader = await command.ExecuteReaderAsync(ct))
        {
            if (!await reader.ReadAsync(ct)) throw new KeyNotFoundException("Object definition was not found.");
            oid = reader.GetFieldValue<uint>(0);
            kind = reader.GetString(1);
            persistence = reader.GetString(2) == "u" ? "UNLOGGED " : "";
            if (kind is "v" or "m")
                return Terminate($"CREATE {(kind == "m" ? "MATERIALIZED " : "")}VIEW {name} AS\n{reader.GetString(4)}");
            if (kind is not ("r" or "p") || reader.GetBoolean(3) || reader.GetBoolean(6))
                throw new NotSupportedException("Use pg_dump to script inherited, foreign, or partition child tables.");
            partitionKey = reader.IsDBNull(5) ? null : reader.GetString(5);
        }

        command.Parameters.Clear();
        var tableId = command.CreateParameter();
        tableId.ParameterName = "@oid";
        tableId.Value = oid;
        command.Parameters.Add(tableId);
        command.CommandText = """
            SELECT quote_ident(a.attname) || ' ' ||
                   CASE WHEN owned.is_serial THEN CASE a.atttypid
                        WHEN 'int2'::regtype THEN 'smallserial'
                        WHEN 'int4'::regtype THEN 'serial'
                        ELSE 'bigserial' END
                        ELSE format_type(a.atttypid, a.atttypmod) END ||
                   COALESCE(' COLLATE ' || quote_ident(n.nspname) || '.' || quote_ident(co.collname), '') ||
                   CASE WHEN a.attidentity = 'a' THEN ' GENERATED ALWAYS AS IDENTITY'
                        WHEN a.attidentity = 'd' THEN ' GENERATED BY DEFAULT AS IDENTITY'
                        WHEN a.attgenerated <> '' THEN ' GENERATED ALWAYS AS (' || pg_get_expr(d.adbin, d.adrelid) || ')' ||
                             CASE WHEN a.attgenerated = 'v' THEN ' VIRTUAL' ELSE ' STORED' END
                        WHEN d.oid IS NOT NULL AND NOT owned.is_serial THEN ' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid) ELSE '' END ||
                   CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
            FROM pg_attribute a
            JOIN pg_type t ON t.oid = a.atttypid
            LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
            CROSS JOIN LATERAL (SELECT a.attidentity = '' AND a.atttypid IN ('int2'::regtype, 'int4'::regtype, 'int8'::regtype)
                AND COALESCE(pg_get_expr(d.adbin, d.adrelid), '') LIKE 'nextval(%'
                AND pg_get_serial_sequence(a.attrelid::regclass::text, a.attname) IS NOT NULL AS is_serial) owned
            LEFT JOIN pg_collation co ON co.oid = a.attcollation AND co.oid <> t.typcollation
            LEFT JOIN pg_namespace n ON n.oid = co.collnamespace
            WHERE a.attrelid = @oid AND a.attnum > 0 AND NOT a.attisdropped
            ORDER BY a.attnum;
            """;
        var columns = await ReadStrings(command, ct);
        command.CommandText = """
            SELECT 'CONSTRAINT ' || quote_ident(conname) || ' ' || pg_get_constraintdef(oid)
            FROM pg_constraint WHERE conrelid = @oid AND contype IN ('p', 'u', 'f', 'c', 'x') ORDER BY conname;
            """;
        columns.AddRange(await ReadStrings(command, ct));
        command.CommandText = """
            SELECT pg_get_indexdef(i.indexrelid)
            FROM pg_index i WHERE i.indrelid = @oid
              AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.conrelid = i.indrelid)
            UNION ALL
            SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = @oid AND NOT tgisinternal;
            """;
        var extras = await ReadStrings(command, ct);
        var partition = partitionKey is null ? "" : $" PARTITION BY {partitionKey}";
        return string.Join("\n\n", new[] { Terminate($"CREATE {persistence}TABLE {name} (\n  {string.Join(",\n  ", columns)}\n){partition}") }
            .Concat(extras.Select(Terminate)));
    }

    private static async Task<string> FirebirdDdl(DbConnection connection, IDatabaseProvider provider,
        DatabaseObjectRequest request, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        AddParameter(command, "@name", request.Name);
        command.CommandText = """
            SELECT RDB$VIEW_SOURCE FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = @name;
            """;
        var name = provider.QuoteIdentifier(request.Name);
        if (await command.ExecuteScalarAsync(ct) is string view)
        {
            command.CommandText = """
                SELECT TRIM(RDB$FIELD_NAME) FROM RDB$RELATION_FIELDS
                WHERE RDB$RELATION_NAME = @name ORDER BY RDB$FIELD_POSITION;
                """;
            var columns = (await ReadStrings(command, ct)).Select(provider.QuoteIdentifier);
            return Terminate($"CREATE VIEW {name} ({string.Join(", ", columns)}) AS\n{view}");
        }

        command.Parameters.Clear();
        command.CommandText = """
            SELECT COUNT(*) FROM RDB$RELATION_FIELDS
            WHERE RDB$RELATION_NAME = 'RDB$RELATION_FIELDS' AND RDB$FIELD_NAME = 'RDB$IDENTITY_TYPE';
            """;
        var identity = Convert.ToInt32(await command.ExecuteScalarAsync(ct)) > 0;
        var identityField = identity ? "r.RDB$IDENTITY_TYPE" : "CAST(NULL AS SMALLINT)";
        AddParameter(command, "@name", request.Name);
        command.CommandText = $"""
            SELECT TRIM(r.RDB$FIELD_NAME), f.RDB$FIELD_TYPE, f.RDB$CHARACTER_LENGTH, f.RDB$FIELD_SUB_TYPE,
                   f.RDB$FIELD_PRECISION, f.RDB$FIELD_SCALE, TRIM(r.RDB$FIELD_SOURCE), f.RDB$COMPUTED_SOURCE,
                   r.RDB$DEFAULT_SOURCE, TRIM(cs.RDB$CHARACTER_SET_NAME), COALESCE(r.RDB$NULL_FLAG, 0),
                   {identityField}
            FROM RDB$RELATION_FIELDS r
            JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = r.RDB$FIELD_SOURCE
            LEFT JOIN RDB$CHARACTER_SETS cs ON cs.RDB$CHARACTER_SET_ID = f.RDB$CHARACTER_SET_ID
            WHERE r.RDB$RELATION_NAME = @name
            ORDER BY r.RDB$FIELD_POSITION;
            """;
        var definitions = new List<string>();
        await using (var reader = await command.ExecuteReaderAsync(ct))
        {
            while (await reader.ReadAsync(ct))
            {
                var columnName = reader.GetString(0);
                var domain = reader.GetString(6);
                var systemDomain = System.Text.RegularExpressions.Regex.IsMatch(domain, @"^RDB\$\d+$");
                var fieldType = Convert.ToInt32(reader.GetValue(1));
                var subtype = reader.IsDBNull(3) ? 0 : Convert.ToInt32(reader.GetValue(3));
                var baseType = FirebirdProvider.MapFirebirdType(fieldType);
                var type = (fieldType, subtype) switch
                {
                    (7 or 8 or 16 or 26, 1 or 2) => $"{(subtype == 1 ? "NUMERIC" : "DECIMAL")}({reader.GetValue(4)},{-Convert.ToInt32(reader.GetValue(5))})",
                    (14 or 37, _) => $"{baseType}({reader.GetValue(2)})",
                    (23, _) => "BOOLEAN",
                    (26, _) => "INT128",
                    (28, _) => "TIME WITH TIME ZONE",
                    (29, _) => "TIMESTAMP WITH TIME ZONE",
                    (261, _) => $"BLOB SUB_TYPE {subtype}",
                    _ => baseType
                };
                if (systemDomain && type.StartsWith("FB_TYPE_", StringComparison.Ordinal))
                    throw new NotSupportedException($"Use Firebird isql to extract the definition of column '{columnName}'.");
                if (systemDomain && !reader.IsDBNull(9))
                    type += $" CHARACTER SET {provider.QuoteIdentifier(reader.GetString(9))}";
                var defaultSql = reader.IsDBNull(8) ? "" : " " + reader.GetString(8);
                if (!reader.IsDBNull(11))
                    defaultSql = $" GENERATED {(Convert.ToInt32(reader.GetValue(11)) == 0 ? "ALWAYS" : "BY DEFAULT")} AS IDENTITY";
                var notNull = Convert.ToInt32(reader.GetValue(10)) == 1 ? " NOT NULL" : "";
                var definition = reader.IsDBNull(7)
                    ? $"{(systemDomain ? type : provider.QuoteIdentifier(domain))}{defaultSql}{notNull}"
                    : $"COMPUTED BY {reader.GetString(7).Trim()}";
                definitions.Add($"{provider.QuoteIdentifier(columnName)} {definition}");
            }
        }
        if (definitions.Count == 0) throw new KeyNotFoundException("Object definition was not found.");
        command.CommandText = """
            SELECT TRIM(rc.RDB$CONSTRAINT_NAME), TRIM(rc.RDB$CONSTRAINT_TYPE), TRIM(s.RDB$FIELD_NAME),
                   TRIM(target.RDB$RELATION_NAME), TRIM(ts.RDB$FIELD_NAME), TRIM(ref.RDB$UPDATE_RULE), TRIM(ref.RDB$DELETE_RULE)
            FROM RDB$RELATION_CONSTRAINTS rc
            JOIN RDB$INDEX_SEGMENTS s ON s.RDB$INDEX_NAME = rc.RDB$INDEX_NAME
            LEFT JOIN RDB$REF_CONSTRAINTS ref ON ref.RDB$CONSTRAINT_NAME = rc.RDB$CONSTRAINT_NAME
            LEFT JOIN RDB$RELATION_CONSTRAINTS target ON target.RDB$CONSTRAINT_NAME = ref.RDB$CONST_NAME_UQ
            LEFT JOIN RDB$INDEX_SEGMENTS ts ON ts.RDB$INDEX_NAME = target.RDB$INDEX_NAME
                AND ts.RDB$FIELD_POSITION = s.RDB$FIELD_POSITION
            WHERE rc.RDB$RELATION_NAME = @name AND rc.RDB$CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
            ORDER BY rc.RDB$CONSTRAINT_NAME, s.RDB$FIELD_POSITION;
            """;
        var constraints = new List<(string Name, string Type, string Column, string? Target, string? TargetColumn, string? Update, string? Delete)>();
        await using (var reader = await command.ExecuteReaderAsync(ct))
        {
            while (await reader.ReadAsync(ct))
            {
                string? Optional(int ordinal) => reader.IsDBNull(ordinal) ? null : reader.GetString(ordinal);
                constraints.Add((reader.GetString(0), reader.GetString(1), reader.GetString(2), Optional(3), Optional(4), Optional(5), Optional(6)));
            }
        }
        foreach (var constraint in constraints.GroupBy(c => c.Name))
        {
            var first = constraint.First();
            var columns = string.Join(", ", constraint.Select(c => provider.QuoteIdentifier(c.Column)));
            var definition = $"CONSTRAINT {provider.QuoteIdentifier(first.Name)} {first.Type} ({columns})";
            if (first.Type == "FOREIGN KEY" && first.Target is not null)
            {
                var referenced = string.Join(", ", constraint.Select(c => provider.QuoteIdentifier(c.TargetColumn!)));
                definition += $" REFERENCES {provider.QuoteIdentifier(first.Target)} ({referenced})";
                if (first.Update is not (null or "RESTRICT" or "NO ACTION")) definition += $" ON UPDATE {first.Update}";
                if (first.Delete is not (null or "RESTRICT" or "NO ACTION")) definition += $" ON DELETE {first.Delete}";
            }
            definitions.Add(definition);
        }
        command.CommandText = """
            SELECT TRIM(rc.RDB$CONSTRAINT_NAME), t.RDB$TRIGGER_SOURCE
            FROM RDB$RELATION_CONSTRAINTS rc
            JOIN RDB$CHECK_CONSTRAINTS cc ON cc.RDB$CONSTRAINT_NAME = rc.RDB$CONSTRAINT_NAME
            JOIN RDB$TRIGGERS t ON t.RDB$TRIGGER_NAME = cc.RDB$TRIGGER_NAME
            WHERE rc.RDB$RELATION_NAME = @name AND rc.RDB$CONSTRAINT_TYPE = 'CHECK'
              AND t.RDB$TRIGGER_SOURCE IS NOT NULL
            ORDER BY rc.RDB$CONSTRAINT_NAME, t.RDB$TRIGGER_TYPE;
            """;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        await using (var reader = await command.ExecuteReaderAsync(ct))
        {
            while (await reader.ReadAsync(ct))
            {
                var constraint = reader.GetString(0);
                var source = reader.GetString(1).Trim();
                if (source.StartsWith("CHECK", StringComparison.OrdinalIgnoreCase) && seen.Add(constraint))
                    definitions.Add($"CONSTRAINT {provider.QuoteIdentifier(constraint)} {source}");
            }
        }
        return $"-- Firebird table definition. Use isql -extract for a full script with dependencies, indexes and triggers.\nCREATE TABLE {name} (\n  {string.Join(",\n  ", definitions)}\n);";
    }

    private static string Terminate(string sql) => sql.TrimEnd().TrimEnd(';') + ";";

    private static async Task<List<string>> ReadStrings(DbCommand command, CancellationToken ct)
    {
        var items = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) items.Add(reader.GetString(0));
        return items;
    }
}
