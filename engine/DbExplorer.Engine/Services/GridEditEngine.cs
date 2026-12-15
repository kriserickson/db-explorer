using System.Data.Common;
using System.Text.Json;
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using Npgsql;

namespace DbExplorer.Engine.Services;

public sealed partial class GridEditEngine
{
    public EditabilityReport AnalyzeEditability(
        string sql,
        List<ResultColumnInfo> columns,
        DatabaseSchemaResponse? cachedSchema,
        DatabaseKind kind = DatabaseKind.Sqlite,
        bool isSingleStatement = true)
    {
        if (columns.Count == 0)
        {
            return new EditabilityReport(false, "Query returned no columns.", null, null, [], []);
        }

        // Only check statement-level clauses when analyzing a single statement;
        // for multi-statement batches, rely strictly on per-column ADO.NET metadata.
        if (isSingleStatement)
        {
            var normalized = SqlDialectLexer.StripComments(sql, kind);
            if (DisallowedClauseRegex().IsMatch(normalized))
            {
                return new EditabilityReport(
                    false,
                    "Read-only: query uses DISTINCT, GROUP BY, HAVING, UNION, or JOIN.",
                    null, null, [], []);
            }
        }

        // Resolve base table strictly from ADO.NET DbColumn metadata (never guess via regex across statements)
        var baseTables = columns
            .Where(c => !string.IsNullOrWhiteSpace(c.BaseTableName))
            .Select(c => (Schema: c.BaseSchemaName, Table: c.BaseTableName!))
            .Distinct()
            .ToList();

        if (baseTables.Count == 0)
        {
            return new EditabilityReport(
                false,
                "Read-only: result columns do not map to an identifiable base table.",
                null, null, [], []);
        }

        if (baseTables.Count > 1)
        {
            return new EditabilityReport(false, "Read-only: result spans multiple base tables.", null, null, [], []);
        }

        var targetSchema = baseTables[0].Schema;
        var targetTable = baseTables[0].Table;

        var schemaTable = cachedSchema?.Objects.FirstOrDefault(t =>
            t.Name.Equals(targetTable, StringComparison.OrdinalIgnoreCase) &&
            (string.IsNullOrWhiteSpace(targetSchema) || t.Schema.Equals(targetSchema, StringComparison.OrdinalIgnoreCase)));

        if (schemaTable is not null && schemaTable.ObjectType.Equals("VIEW", StringComparison.OrdinalIgnoreCase))
        {
            return new EditabilityReport(false, "Read-only: target object is a VIEW.", targetSchema, targetTable, [], []);
        }

        // Only columns genuinely backed by targetTable can serve as row locator keys
        var tableBackedColumns = columns
            .Where(c => c.BaseTableName is not null && c.BaseTableName.Equals(targetTable, StringComparison.OrdinalIgnoreCase))
            .ToList();

        // 1. Primary keys from ADO.NET metadata (table-backed only)
        var keyColumns = tableBackedColumns
            .Where(c => c.IsKey)
            .Select(c => c.BaseColumnName ?? c.Name)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

        // 2. Fallback to introspected table PKs present as table-backed columns in the result
        if (keyColumns.Count == 0 && schemaTable is not null)
        {
            var tablePks = schemaTable.Columns
                .Where(c => c.IsPrimaryKey)
                .Select(c => c.Name)
                .ToList();

            var backedColNames = tableBackedColumns
                .Select(c => c.BaseColumnName ?? c.Name)
                .ToHashSet(StringComparer.OrdinalIgnoreCase);

            if (tablePks.Count > 0 && tablePks.All(pk => backedColNames.Contains(pk)))
            {
                keyColumns = tablePks;
            }
        }

        // 3. Fallback to NOT NULL UNIQUE column (table-backed only)
        if (keyColumns.Count == 0)
        {
            var uniqueCol = tableBackedColumns.FirstOrDefault(c => c.IsUnique && !c.AllowDbNull);
            if (uniqueCol is not null)
            {
                keyColumns = [uniqueCol.BaseColumnName ?? uniqueCol.Name];
            }
        }

        // 4. Verified SQLite hidden rowid fallback (checking WITHOUT ROWID, user-column shadowing,
        //    and direct SELECT projection so aliased expressions like `1 AS rowid` are rejected).
        //    PostgreSQL ctid / Firebird RDB$DB_KEY remain read-only until typed locator binding is implemented.
        string? verifiedSqliteRowIdCol = null;
        if (keyColumns.Count == 0 && isSingleStatement && kind == DatabaseKind.Sqlite && schemaTable is { HasRowId: true })
        {
            var declaredColNames = schemaTable.Columns
                .Select(c => c.Name)
                .ToHashSet(StringComparer.OrdinalIgnoreCase);

            var selectList = ExtractTopLevelSelectItems(SqlDialectLexer.StripComments(sql, kind));
            var candidate = columns.FirstOrDefault(c =>
            {
                var colName = c.Name;
                if (!SqliteRowIdNames.Contains(colName, StringComparer.OrdinalIgnoreCase)) return false;

                // Ensure the key column name we will emit in WHERE "<colName>" = @p0 is NOT shadowed
                if (declaredColNames.Contains(colName)) return false;

                // Verify the SELECT projection directly references an unshadowed rowid alias matching colName
                // (supports `rowid`, `t.rowid`, `_rowid_ AS _rowid_`, and rejects `1 AS rowid` or shadowed columns)
                if (c.Ordinal >= selectList.Count) return false;
                var proj = selectList[c.Ordinal].Trim();
                var m = DirectSqliteRowIdProjectionRegex().Match(proj);
                if (!m.Success) return false;

                var projIdent = m.Groups["ident"].Value;
                if (declaredColNames.Contains(projIdent)) return false;
                return projIdent.Equals(colName, StringComparison.OrdinalIgnoreCase);
            });

            if (candidate is not null)
            {
                verifiedSqliteRowIdCol = candidate.Name;
                keyColumns = [candidate.Name];
            }
        }

        if (keyColumns.Count == 0)
        {
            var hint = kind == DatabaseKind.Sqlite && schemaTable is { HasRowId: true }
                ? " (or include unshadowed `rowid`)"
                : string.Empty;
            return new EditabilityReport(
                false,
                $"Read-only: include primary key column(s) of '{targetTable}'{hint} to enable inline editing.",
                targetSchema, targetTable, [], []);
        }

        var editableCols = tableBackedColumns
            .Where(c =>
                !c.IsReadOnly &&
                !c.IsAutoIncrement &&
                (verifiedSqliteRowIdCol is null || !c.Name.Equals(verifiedSqliteRowIdCol, StringComparison.OrdinalIgnoreCase)))
            .Select(c => c.Name)
            .ToList();

        return new EditabilityReport(true, null, targetSchema, targetTable, keyColumns, editableCols);
    }

    private sealed record PreparedStatement(GeneratedStatement Statement, Dictionary<string, string> ParameterTypes);

    public List<GeneratedStatement> BuildStatements(IDatabaseProvider provider, GridChangesetRequest changeset)
        => BuildPreparedStatements(provider, changeset).Select(p => p.Statement).ToList();

    private List<PreparedStatement> BuildPreparedStatements(IDatabaseProvider provider, GridChangesetRequest changeset)
    {
        var statements = new List<PreparedStatement>();
        var tableSql = provider.FormatQualifiedTable(changeset.TargetSchema, changeset.TargetTable);
        var columnTypes = changeset.ColumnTypes is { Count: > 0 }
            ? new Dictionary<string, string>(changeset.ColumnTypes, StringComparer.OrdinalIgnoreCase)
            : null;

        foreach (var update in changeset.Updates)
        {
            if (update.ChangedValues.Count == 0) continue;

            var paramIdx = 0;
            var parameters = new Dictionary<string, object?>();
            var parameterTypes = new Dictionary<string, string>();
            var setClauses = new List<string>();
            foreach (var (col, val) in update.ChangedValues)
            {
                var pName = provider.ParameterName(paramIdx++);
                setClauses.Add($"{provider.QuoteIdentifier(col)} = {pName}");
                parameters[pName] = UnwrapJsonElement(val);
                if (columnTypes is not null && columnTypes.TryGetValue(col, out var colType))
                {
                    parameterTypes[pName] = colType;
                }
            }

            var whereClauses = BuildWhereClauses(provider, changeset.KeyColumns, update.KeyValues, ref paramIdx, parameters);
            var sql = $"UPDATE {tableSql} SET {string.Join(", ", setClauses)} WHERE {string.Join(" AND ", whereClauses)};";
            statements.Add(new PreparedStatement(new GeneratedStatement(sql, parameters), parameterTypes));
        }

        foreach (var insert in changeset.Inserts)
        {
            if (insert.Count == 0) continue;

            var paramIdx = 0;
            var parameters = new Dictionary<string, object?>();
            var parameterTypes = new Dictionary<string, string>();
            var cols = new List<string>();
            var vals = new List<string>();
            foreach (var (col, val) in insert)
            {
                var pName = provider.ParameterName(paramIdx++);
                cols.Add(provider.QuoteIdentifier(col));
                vals.Add(pName);
                parameters[pName] = UnwrapJsonElement(val);
                if (columnTypes is not null && columnTypes.TryGetValue(col, out var colType))
                {
                    parameterTypes[pName] = colType;
                }
            }

            var sql = $"INSERT INTO {tableSql} ({string.Join(", ", cols)}) VALUES ({string.Join(", ", vals)});";
            statements.Add(new PreparedStatement(new GeneratedStatement(sql, parameters), parameterTypes));
        }

        foreach (var deleteKey in changeset.Deletes)
        {
            var paramIdx = 0;
            var parameters = new Dictionary<string, object?>();
            var whereClauses = BuildWhereClauses(provider, changeset.KeyColumns, deleteKey, ref paramIdx, parameters);
            var sql = $"DELETE FROM {tableSql} WHERE {string.Join(" AND ", whereClauses)};";
            statements.Add(new PreparedStatement(new GeneratedStatement(sql, parameters), []));
        }

        return statements;
    }

    internal static void BindStatementParameters(
        DbCommand cmd,
        GeneratedStatement stmt,
        IReadOnlyDictionary<string, string>? parameterTypes)
    {
        foreach (var (pName, pVal) in stmt.Parameters)
        {
            var p = cmd.CreateParameter();
            p.ParameterName = pName;
            p.Value = pVal ?? DBNull.Value;
            if (p is NpgsqlParameter pgParam &&
                parameterTypes is not null &&
                parameterTypes.TryGetValue(pName, out var colType))
            {
                var normalized = colType.Trim().ToLowerInvariant().Split('(')[0].Trim();
                if (normalized is "json" or "jsonb")
                {
                    pgParam.DataTypeName = normalized;
                }
            }
            cmd.Parameters.Add(p);
        }
    }

    public async Task<GridApplyResponse> ApplyChangesetAsync(
        DbConnection connection,
        IDatabaseProvider provider,
        GridChangesetRequest changeset,
        bool dryRun,
        CancellationToken ct)
    {
        var prepared = BuildPreparedStatements(provider, changeset);
        var statements = prepared.Select(p => p.Statement).ToList();
        if (dryRun || statements.Count == 0)
        {
            return new GridApplyResponse(false, 0, statements);
        }

        await using var tx = await connection.BeginTransactionAsync(ct);
        var affected = 0;
        try
        {
            foreach (var item in prepared)
            {
                var stmt = item.Statement;
                await using var cmd = connection.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = stmt.Sql;

                BindStatementParameters(cmd, stmt, item.ParameterTypes);

                var stmtAffected = await cmd.ExecuteNonQueryAsync(ct);
                var isSingleRowMutation =
                    stmt.Sql.StartsWith("UPDATE ", StringComparison.OrdinalIgnoreCase) ||
                    stmt.Sql.StartsWith("DELETE ", StringComparison.OrdinalIgnoreCase);

                if (isSingleRowMutation && stmtAffected > 1)
                {
                    throw new InvalidOperationException(
                        $"Safety abort: single-row grid statement matched {stmtAffected} rows. Transaction rolled back to prevent unintended mass modification.");
                }

                affected += stmtAffected;
            }

            await tx.CommitAsync(ct);
            return new GridApplyResponse(true, affected, statements);
        }
        catch (Exception ex)
        {
            EngineDiagnostics.Failure("Apply result grid changes", ex, provider.Kind);
            await tx.RollbackAsync(ct);
            return new GridApplyResponse(false, 0, statements, ex.Message);
        }
    }

    /// <summary>
    /// Applies a grid changeset inside an already-open session transaction using a dialect savepoint
    /// so failures roll back only the grid batch without committing or rolling back the outer transaction.
    /// </summary>
    public async Task<GridApplyResponse> ApplyChangesetInActiveTransactionAsync(
        DbConnection connection,
        IDatabaseProvider provider,
        DatabaseKind kind,
        DbTransaction? managedTransaction,
        GridChangesetRequest changeset,
        CancellationToken ct)
    {
        var prepared = BuildPreparedStatements(provider, changeset);
        var statements = prepared.Select(p => p.Statement).ToList();
        if (statements.Count == 0)
        {
            return new GridApplyResponse(false, 0, statements);
        }

        const string savepoint = "_dbexp_grid_apply";
        var createSavepointSql = kind == DatabaseKind.SqlServer
            ? $"SAVE TRANSACTION {savepoint};"
            : $"SAVEPOINT {savepoint};";
        var rollbackSavepointSql = kind == DatabaseKind.SqlServer
            ? $"ROLLBACK TRANSACTION {savepoint};"
            : $"ROLLBACK TO SAVEPOINT {savepoint};";
        var releaseSavepointSql = kind == DatabaseKind.SqlServer
            ? null
            : $"RELEASE SAVEPOINT {savepoint};";

        await ExecuteControlSqlAsync(connection, managedTransaction, createSavepointSql, ct);

        var affected = 0;
        try
        {
            foreach (var item in prepared)
            {
                var stmt = item.Statement;
                await using var cmd = connection.CreateCommand();
                if (managedTransaction is not null) cmd.Transaction = managedTransaction;
                cmd.CommandText = stmt.Sql;

                BindStatementParameters(cmd, stmt, item.ParameterTypes);

                var stmtAffected = await cmd.ExecuteNonQueryAsync(ct);
                var isSingleRowMutation =
                    stmt.Sql.StartsWith("UPDATE ", StringComparison.OrdinalIgnoreCase) ||
                    stmt.Sql.StartsWith("DELETE ", StringComparison.OrdinalIgnoreCase);

                if (isSingleRowMutation && stmtAffected > 1)
                {
                    throw new InvalidOperationException(
                        $"Safety abort: single-row grid statement matched {stmtAffected} rows. Savepoint rolled back to prevent unintended mass modification.");
                }

                affected += stmtAffected;
            }

            if (releaseSavepointSql is not null)
            {
                await ExecuteControlSqlAsync(connection, managedTransaction, releaseSavepointSql, ct);
            }

            return new GridApplyResponse(true, affected, statements);
        }
        catch (Exception ex)
        {
            EngineDiagnostics.Failure("Apply result grid changes", ex, kind);
            try
            {
                await ExecuteControlSqlAsync(connection, managedTransaction, rollbackSavepointSql, CancellationToken.None);
                if (releaseSavepointSql is not null)
                {
                    await ExecuteControlSqlAsync(connection, managedTransaction, releaseSavepointSql, CancellationToken.None);
                }
            }
            catch { }

            return new GridApplyResponse(false, 0, statements, ex.Message);
        }
    }

    private static async Task ExecuteControlSqlAsync(
        DbConnection connection,
        DbTransaction? tx,
        string sql,
        CancellationToken ct)
    {
        await using var cmd = connection.CreateCommand();
        if (tx is not null) cmd.Transaction = tx;
        cmd.CommandText = sql;
        await cmd.ExecuteNonQueryAsync(ct);
    }

    private static readonly string[] SqliteRowIdNames = ["rowid", "_rowid_", "oid"];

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
            JsonValueKind.Number => el.TryGetInt64(out var i)
                ? i
                : el.TryGetDecimal(out var dec) ? dec : el.GetDouble(),
            _ => el.GetRawText()
        };
    }

    private static string StripComments(string sql)
    {
        var noBlock = BlockCommentRegex().Replace(sql, " ");
        return LineCommentRegex().Replace(noBlock, " ");
    }

    private static List<string> ExtractTopLevelSelectItems(string sql)
    {
        var trimmed = sql.TrimStart();
        if (!trimmed.StartsWith("SELECT", StringComparison.OrdinalIgnoreCase)) return [];

        var pos = 6;
        var depth = 0;
        var inSingle = false;
        var inDouble = false;
        var items = new List<string>();
        var start = pos;

        for (var i = pos; i < trimmed.Length; i++)
        {
            var ch = trimmed[i];
            if (inSingle) { if (ch == '\'') inSingle = false; continue; }
            if (inDouble) { if (ch == '"') inDouble = false; continue; }
            if (ch == '\'') { inSingle = true; continue; }
            if (ch == '"') { inDouble = true; continue; }
            if (ch == '(') { depth++; continue; }
            if (ch == ')') { depth = Math.Max(0, depth - 1); continue; }

            if (depth == 0)
            {
                if (ch == ',')
                {
                    items.Add(trimmed[start..i].Trim());
                    start = i + 1;
                    continue;
                }

                if ((ch == 'F' || ch == 'f') &&
                    i + 4 <= trimmed.Length &&
                    (i == 0 || char.IsWhiteSpace(trimmed[i - 1])) &&
                    trimmed.AsSpan(i, 4).Equals("FROM", StringComparison.OrdinalIgnoreCase) &&
                    (i + 4 == trimmed.Length || char.IsWhiteSpace(trimmed[i + 4])))
                {
                    items.Add(trimmed[start..i].Trim());
                    return items;
                }
            }
        }

        return items;
    }

    [GeneratedRegex(@"/\*[\s\S]*?\*/")]
    private static partial Regex BlockCommentRegex();

    [GeneratedRegex(@"--[^\r\n]*")]
    private static partial Regex LineCommentRegex();

    [GeneratedRegex(@"\b(DISTINCT|GROUP\s+BY|HAVING|UNION|INTERSECT|EXCEPT|JOIN)\b", RegexOptions.IgnoreCase)]
    private static partial Regex DisallowedClauseRegex();

    [GeneratedRegex(@"^(?:[\w""`\[\]]+\.)?[""`\[\]]?(?<ident>rowid|_rowid_|oid)[""`\[\]]?(?:\s+(?:AS\s+)?[""`\[\]]?(?<alias>rowid|_rowid_|oid)[""`\[\]]?)?$", RegexOptions.IgnoreCase)]
    private static partial Regex DirectSqliteRowIdProjectionRegex();
}
