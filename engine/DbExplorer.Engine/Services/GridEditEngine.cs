using System.Data.Common;
using System.Text.Json;
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;

namespace DbExplorer.Engine.Services;

public sealed partial class GridEditEngine
{
    public EditabilityReport AnalyzeEditability(
        string sql,
        List<ResultColumnInfo> columns,
        DatabaseSchemaResponse? cachedSchema,
        DatabaseKind kind = DatabaseKind.Sqlite)
    {
        if (columns.Count == 0)
        {
            return new EditabilityReport(false, "Query returned no columns.", null, null, [], []);
        }

        // Guard against aggregates, DISTINCT, GROUP BY, UNION, or multi-table joins in v1
        var normalized = StripComments(sql);
        if (DisallowedClauseRegex().IsMatch(normalized))
        {
            return new EditabilityReport(
                false,
                "Read-only: query uses DISTINCT, GROUP BY, HAVING, UNION, or JOIN.",
                null, null, [], []);
        }

        // Determine base table from ADO.NET DbColumn metadata first, fallback to SQL FROM clause
        var baseTables = columns
            .Where(c => !string.IsNullOrWhiteSpace(c.BaseTableName))
            .Select(c => (Schema: c.BaseSchemaName, Table: c.BaseTableName!))
            .Distinct()
            .ToList();

        string? targetSchema = null;
        string? targetTable = null;

        if (baseTables.Count == 1)
        {
            targetSchema = baseTables[0].Schema;
            targetTable = baseTables[0].Table;
        }
        else if (baseTables.Count > 1)
        {
            return new EditabilityReport(false, "Read-only: result spans multiple base tables.", null, null, [], []);
        }
        else
        {
            var match = SimpleFromRegex().Match(normalized);
            if (!match.Success)
            {
                return new EditabilityReport(false, "Read-only: could not resolve a single base table.", null, null, [], []);
            }

            targetSchema = match.Groups["schema"].Success ? Unquote(match.Groups["schema"].Value) : null;
            targetTable = Unquote(match.Groups["table"].Value);
        }

        // 1. Primary keys from ADO.NET metadata
        var keyColumns = columns
            .Where(c => c.IsKey)
            .Select(c => c.BaseColumnName ?? c.Name)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

        var schemaTable = cachedSchema?.Objects.FirstOrDefault(t =>
            t.Name.Equals(targetTable, StringComparison.OrdinalIgnoreCase) &&
            (string.IsNullOrWhiteSpace(targetSchema) || t.Schema.Equals(targetSchema, StringComparison.OrdinalIgnoreCase)));

        if (schemaTable is not null)
        {
            if (schemaTable.ObjectType.Equals("VIEW", StringComparison.OrdinalIgnoreCase))
            {
                return new EditabilityReport(false, "Read-only: target object is a VIEW.", targetSchema, targetTable, [], []);
            }

            // 2. Fallback to introspected table PKs present in the result set
            if (keyColumns.Count == 0)
            {
                var tablePks = schemaTable.Columns
                    .Where(c => c.IsPrimaryKey)
                    .Select(c => c.Name)
                    .ToList();

                var resultColNames = columns.Select(c => c.BaseColumnName ?? c.Name).ToHashSet(StringComparer.OrdinalIgnoreCase);
                if (tablePks.Count > 0 && tablePks.All(pk => resultColNames.Contains(pk)))
                {
                    keyColumns = tablePks;
                }
            }
        }

        // 3. Fallback to NOT NULL UNIQUE column
        if (keyColumns.Count == 0)
        {
            var uniqueCol = columns.FirstOrDefault(c => c.IsUnique && !c.AllowDbNull);
            if (uniqueCol is not null)
            {
                keyColumns = [uniqueCol.BaseColumnName ?? uniqueCol.Name];
            }
        }

        // 4. Fallback to engine row-ID pseudo-column (rowid / ctid / RDB$DB_KEY)
        var pseudoRowIdNames = GetEngineRowIdNames(kind);
        if (keyColumns.Count == 0 && pseudoRowIdNames.Length > 0)
        {
            var rowIdCol = columns.FirstOrDefault(c =>
                pseudoRowIdNames.Contains(c.Name, StringComparer.OrdinalIgnoreCase) ||
                (c.BaseColumnName is not null && pseudoRowIdNames.Contains(c.BaseColumnName, StringComparer.OrdinalIgnoreCase)));
            if (rowIdCol is not null)
            {
                keyColumns = [rowIdCol.Name];
            }
        }

        if (keyColumns.Count == 0)
        {
            var hint = pseudoRowIdNames.Length > 0
                ? $" (or include `{pseudoRowIdNames[0]}`)"
                : string.Empty;
            return new EditabilityReport(
                false,
                $"Read-only: include primary key column(s) of '{targetTable}'{hint} to enable inline editing.",
                targetSchema, targetTable, [], []);
        }

        var editableCols = columns
            .Where(c =>
                !c.IsReadOnly &&
                !c.IsAutoIncrement &&
                !pseudoRowIdNames.Contains(c.Name, StringComparer.OrdinalIgnoreCase) &&
                (string.IsNullOrWhiteSpace(c.BaseTableName) || c.BaseTableName.Equals(targetTable, StringComparison.OrdinalIgnoreCase)))
            .Select(c => c.Name)
            .ToList();

        return new EditabilityReport(true, null, targetSchema, targetTable, keyColumns, editableCols);
    }

    private static string[] GetEngineRowIdNames(DatabaseKind kind) => kind switch
    {
        DatabaseKind.Sqlite => ["rowid", "_rowid_", "oid"],
        DatabaseKind.Postgres => ["ctid"],
        DatabaseKind.Firebird => ["RDB$DB_KEY"],
        _ => []
    };

    public List<GeneratedStatement> BuildStatements(IDatabaseProvider provider, GridChangesetRequest changeset)
    {
        var statements = new List<GeneratedStatement>();
        var tableSql = provider.FormatQualifiedTable(changeset.TargetSchema, changeset.TargetTable);

        foreach (var update in changeset.Updates)
        {
            if (update.ChangedValues.Count == 0) continue;

            var paramIdx = 0;
            var parameters = new Dictionary<string, object?>();
            var setClauses = new List<string>();
            foreach (var (col, val) in update.ChangedValues)
            {
                var pName = provider.ParameterName(paramIdx++);
                setClauses.Add($"{provider.QuoteIdentifier(col)} = {pName}");
                parameters[pName] = UnwrapJsonElement(val);
            }

            var whereClauses = BuildWhereClauses(provider, changeset.KeyColumns, update.KeyValues, ref paramIdx, parameters);
            var sql = $"UPDATE {tableSql} SET {string.Join(", ", setClauses)} WHERE {string.Join(" AND ", whereClauses)};";
            statements.Add(new GeneratedStatement(sql, parameters));
        }

        foreach (var insert in changeset.Inserts)
        {
            if (insert.Count == 0) continue;

            var paramIdx = 0;
            var parameters = new Dictionary<string, object?>();
            var cols = new List<string>();
            var vals = new List<string>();
            foreach (var (col, val) in insert)
            {
                var pName = provider.ParameterName(paramIdx++);
                cols.Add(provider.QuoteIdentifier(col));
                vals.Add(pName);
                parameters[pName] = UnwrapJsonElement(val);
            }

            var sql = $"INSERT INTO {tableSql} ({string.Join(", ", cols)}) VALUES ({string.Join(", ", vals)});";
            statements.Add(new GeneratedStatement(sql, parameters));
        }

        foreach (var deleteKey in changeset.Deletes)
        {
            var paramIdx = 0;
            var parameters = new Dictionary<string, object?>();
            var whereClauses = BuildWhereClauses(provider, changeset.KeyColumns, deleteKey, ref paramIdx, parameters);
            var sql = $"DELETE FROM {tableSql} WHERE {string.Join(" AND ", whereClauses)};";
            statements.Add(new GeneratedStatement(sql, parameters));
        }

        return statements;
    }

    public async Task<GridApplyResponse> ApplyChangesetAsync(
        DbConnection connection,
        IDatabaseProvider provider,
        GridChangesetRequest changeset,
        bool dryRun,
        CancellationToken ct)
    {
        var statements = BuildStatements(provider, changeset);
        if (dryRun || statements.Count == 0)
        {
            return new GridApplyResponse(false, 0, statements);
        }

        await using var tx = await connection.BeginTransactionAsync(ct);
        var affected = 0;
        try
        {
            foreach (var stmt in statements)
            {
                await using var cmd = connection.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = stmt.Sql;

                foreach (var (pName, pVal) in stmt.Parameters)
                {
                    var p = cmd.CreateParameter();
                    p.ParameterName = pName;
                    p.Value = pVal ?? DBNull.Value;
                    cmd.Parameters.Add(p);
                }

                affected += await cmd.ExecuteNonQueryAsync(ct);
            }

            await tx.CommitAsync(ct);
            return new GridApplyResponse(true, affected, statements);
        }
        catch (Exception ex)
        {
            await tx.RollbackAsync(ct);
            return new GridApplyResponse(false, 0, statements, ex.Message);
        }
    }

    private static List<string> BuildWhereClauses(
        IDatabaseProvider provider,
        List<string> keyColumns,
        Dictionary<string, object?> keyValues,
        ref int paramIdx,
        Dictionary<string, object?> parameters)
    {
        var clauses = new List<string>();
        foreach (var keyCol in keyColumns)
        {
            if (!keyValues.TryGetValue(keyCol, out var rawVal))
            {
                throw new InvalidOperationException($"Missing key column value '{keyCol}' for row update/delete.");
            }

            var val = UnwrapJsonElement(rawVal);
            if (val is null)
            {
                clauses.Add($"{provider.QuoteIdentifier(keyCol)} IS NULL");
            }
            else
            {
                var pName = provider.ParameterName(paramIdx++);
                clauses.Add($"{provider.QuoteIdentifier(keyCol)} = {pName}");
                parameters[pName] = val;
            }
        }
        return clauses;
    }

    private static object? UnwrapJsonElement(object? val)
    {
        if (val is not JsonElement el) return val;
        return el.ValueKind switch
        {
            JsonValueKind.Null or JsonValueKind.Undefined => null,
            JsonValueKind.String => el.GetString(),
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            JsonValueKind.Number => el.TryGetInt64(out var i) ? i : el.GetDouble(),
            _ => el.GetRawText()
        };
    }

    private static string StripComments(string sql)
    {
        var noBlock = BlockCommentRegex().Replace(sql, " ");
        return LineCommentRegex().Replace(noBlock, " ");
    }

    private static string Unquote(string token) => token.Trim('"', '`', '[', ']');

    [GeneratedRegex(@"/\*[\s\S]*?\*/")]
    private static partial Regex BlockCommentRegex();

    [GeneratedRegex(@"--[^\r\n]*")]
    private static partial Regex LineCommentRegex();

    [GeneratedRegex(@"\b(DISTINCT|GROUP\s+BY|HAVING|UNION|INTERSECT|EXCEPT|JOIN)\b", RegexOptions.IgnoreCase)]
    private static partial Regex DisallowedClauseRegex();

    [GeneratedRegex(@"\bFROM\s+(?:(?<schema>[\w""`\[\]]+)\.)?(?<table>[\w""`\[\]]+)", RegexOptions.IgnoreCase)]
    private static partial Regex SimpleFromRegex();
}
