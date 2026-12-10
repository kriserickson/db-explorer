using System.Data.Common;
using System.Globalization;
using System.Text;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;

namespace DbExplorer.Engine.Services;

public sealed record DataTableEndpoint(string ConnectionId, string? Database, string Schema, string Table);

public sealed record DataCompareRequest(
    DataTableEndpoint Source,
    DataTableEndpoint Target,
    List<string>? KeyColumns = null,
    List<string>? CompareColumns = null,
    int MaxRows = 2000
);

public sealed record DataRowDiff(
    string Kind, // "missing-in-target" | "only-in-target" | "different"
    Dictionary<string, object?> KeyValues,
    Dictionary<string, object?>? SourceValues,
    Dictionary<string, object?>? TargetValues,
    List<string> ChangedColumns
);

public sealed record DataCompareResponse(
    List<string> KeyColumns,
    List<string> ComparedColumns,
    List<string> SourceOnlyColumns,
    List<string> TargetOnlyColumns,
    int SourceRowCount,
    int TargetRowCount,
    int MatchingRowCount,
    int MissingInTargetCount,
    int OnlyInTargetCount,
    int DifferentRowCount,
    int DuplicateSourceKeys,
    int DuplicateTargetKeys,
    bool SourceTruncated,
    bool TargetTruncated,
    List<DataRowDiff> Differences,
    string SyncSql,
    bool HasExecutableSql
);

public sealed class DataCompareService(ProjectService projects, QueryExecutionService queries)
{
    private const int DefaultMaxRows = 2_000;
    private const int AbsoluteMaxRows = 10_000;
    private const int MaxReturnedDiffs = 1_000;

    private sealed record ColumnPair(string DisplayName, string SourceColumn, string TargetColumn);

    private sealed record LoadedTable(
        IDatabaseProvider Provider,
        SchemaTableInfo Table,
        string? EffectiveDatabase
    );

    private sealed record RowSnapshot(
        Dictionary<string, object?> Values,
        Dictionary<string, object?> KeyValues
    );

    public async Task<DataCompareResponse> CompareAsync(string projectId, DataCompareRequest request, CancellationToken ct)
    {
        var project = projects.GetProject(projectId);
        var sourceConfig = FindConnection(project, request.Source.ConnectionId);
        var targetConfig = FindConnection(project, request.Target.ConnectionId);

        var sourceDb = QueryExecutionService.ResolveEffectiveDatabase(sourceConfig, request.Source.Database);
        var targetDb = QueryExecutionService.ResolveEffectiveDatabase(targetConfig, request.Target.Database);
        if (sourceConfig.Id == targetConfig.Id &&
            string.Equals(sourceDb, targetDb, StringComparison.OrdinalIgnoreCase) &&
            string.Equals(request.Source.Schema, request.Target.Schema, StringComparison.OrdinalIgnoreCase) &&
            string.Equals(request.Source.Table, request.Target.Table, StringComparison.OrdinalIgnoreCase))
        {
            throw new ArgumentException("Choose two different tables or databases to compare.");
        }

        var maxRows = Math.Clamp(request.MaxRows <= 0 ? DefaultMaxRows : request.MaxRows, 1, AbsoluteMaxRows);

        var sourceMeta = await LoadTableMetadataAsync(project, sourceConfig, request.Source, ct);
        var targetMeta = await LoadTableMetadataAsync(project, targetConfig, request.Target, ct);

        var (commonPairs, sourceOnlyCols, targetOnlyCols) = MatchColumns(sourceMeta.Table, targetMeta.Table);
        if (commonPairs.Count == 0)
            throw new ArgumentException("The selected tables have no matching columns to compare.");

        var pairByName = new Dictionary<string, ColumnPair>(StringComparer.OrdinalIgnoreCase);
        foreach (var pair in commonPairs) pairByName.TryAdd(pair.DisplayName, pair);

        var keyPairs = ResolveKeyColumns(request.KeyColumns, sourceMeta.Table, targetMeta.Table, pairByName);
        if (keyPairs.Count == 0)
            throw new ArgumentException("Select at least one key column to match rows.");

        var keyNameSet = keyPairs.Select(p => p.DisplayName).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var comparePairs = ResolveCompareColumns(request.CompareColumns, commonPairs, keyNameSet, pairByName);
        var selectedPairs = keyPairs.Concat(comparePairs).ToList();

        var (sourceRows, sourceCount, sourceTruncated, sourceDupes) =
            await ReadRowsAsync(project, sourceConfig, sourceMeta, request.Source.Database, selectedPairs, keyPairs, isSource: true, maxRows, ct);
        var (targetRows, targetCount, targetTruncated, targetDupes) =
            await ReadRowsAsync(project, targetConfig, targetMeta, request.Target.Database, selectedPairs, keyPairs, isSource: false, maxRows, ct);

        var allKeys = sourceRows.Keys.Union(targetRows.Keys, StringComparer.Ordinal).OrderBy(k => k, StringComparer.Ordinal);
        var differences = new List<DataRowDiff>();
        var matching = 0;
        var missingInTarget = 0;
        var onlyInTarget = 0;
        var different = 0;

        foreach (var canonicalKey in allKeys)
        {
            var inSource = sourceRows.TryGetValue(canonicalKey, out var srcRow);
            var inTarget = targetRows.TryGetValue(canonicalKey, out var tgtRow);

            if (inSource && !inTarget)
            {
                missingInTarget++;
                if (differences.Count < MaxReturnedDiffs)
                    differences.Add(new("missing-in-target", srcRow!.KeyValues, srcRow.Values, null, []));
                continue;
            }
            if (!inSource && inTarget)
            {
                onlyInTarget++;
                if (differences.Count < MaxReturnedDiffs)
                    differences.Add(new("only-in-target", tgtRow!.KeyValues, null, tgtRow.Values, []));
                continue;
            }

            var changedCols = new List<string>();
            foreach (var col in comparePairs)
            {
                if (!ValuesEqual(srcRow!.Values[col.DisplayName], tgtRow!.Values[col.DisplayName]))
                    changedCols.Add(col.DisplayName);
            }

            if (changedCols.Count == 0)
            {
                matching++;
            }
            else
            {
                different++;
                if (differences.Count < MaxReturnedDiffs)
                    differences.Add(new("different", srcRow!.KeyValues, srcRow.Values, tgtRow!.Values, changedCols));
            }
        }

        var (syncSql, hasExecutableSql) = BuildSyncSql(
            targetMeta,
            selectedPairs,
            keyPairs,
            differences,
            missingInTarget,
            different,
            onlyInTarget,
            sourceTruncated || targetTruncated,
            sourceDupes > 0 || targetDupes > 0);

        return new DataCompareResponse(
            KeyColumns: keyPairs.Select(p => p.DisplayName).ToList(),
            ComparedColumns: comparePairs.Select(p => p.DisplayName).ToList(),
            SourceOnlyColumns: sourceOnlyCols,
            TargetOnlyColumns: targetOnlyCols,
            SourceRowCount: sourceCount,
            TargetRowCount: targetCount,
            MatchingRowCount: matching,
            MissingInTargetCount: missingInTarget,
            OnlyInTargetCount: onlyInTarget,
            DifferentRowCount: different,
            DuplicateSourceKeys: sourceDupes,
            DuplicateTargetKeys: targetDupes,
            SourceTruncated: sourceTruncated,
            TargetTruncated: targetTruncated,
            Differences: differences,
            SyncSql: syncSql,
            HasExecutableSql: hasExecutableSql
        );
    }

    private async Task<LoadedTable> LoadTableMetadataAsync(
        ProjectManifest project,
        ConnectionConfig config,
        DataTableEndpoint endpoint,
        CancellationToken ct)
    {
        var (connection, provider, tunnel) = await queries.OpenConnectionAsync(project, config, ct, endpoint.Database);
        using (tunnel)
        await using (connection)
        {
            var schema = await provider.IntrospectSchemaAsync(connection, config, ct);
            var table = FindTable(schema.Objects, endpoint.Schema, endpoint.Table)
                ?? throw new KeyNotFoundException($"Table '{endpoint.Table}' could not be found in {config.Name}.");
            var effectiveDb = QueryExecutionService.ResolveEffectiveDatabase(config, endpoint.Database);
            return new LoadedTable(provider, table, effectiveDb);
        }
    }

    private async Task<(Dictionary<string, RowSnapshot> Rows, int RowCount, bool Truncated, int DuplicateKeys)> ReadRowsAsync(
        ProjectManifest project,
        ConnectionConfig config,
        LoadedTable meta,
        string? database,
        List<ColumnPair> selectedPairs,
        List<ColumnPair> keyPairs,
        bool isSource,
        int maxRows,
        CancellationToken ct)
    {
        var (connection, provider, tunnel) = await queries.OpenConnectionAsync(project, config, ct, database);
        using (tunnel)
        await using (connection)
        await using (var command = connection.CreateCommand())
        {
            command.CommandTimeout = 30;
            var selectList = string.Join(", ", selectedPairs.Select(p =>
                provider.QuoteIdentifier(isSource ? p.SourceColumn : p.TargetColumn)));
            var orderList = string.Join(", ", keyPairs.Select(p =>
                provider.QuoteIdentifier(isSource ? p.SourceColumn : p.TargetColumn)));
            var schemaName = provider.Kind == DatabaseKind.MySql && !string.IsNullOrWhiteSpace(meta.EffectiveDatabase)
                ? meta.EffectiveDatabase
                : meta.Table.Schema;
            var qualified = provider.FormatQualifiedTable(schemaName, meta.Table.Name);
            var fetchLimit = maxRows + 1;

            command.CommandText = provider.Kind switch
            {
                DatabaseKind.SqlServer => $"SELECT TOP ({fetchLimit}) {selectList} FROM {qualified} ORDER BY {orderList};",
                DatabaseKind.Firebird => $"SELECT FIRST {fetchLimit} {selectList} FROM {qualified} ORDER BY {orderList}",
                _ => $"SELECT {selectList} FROM {qualified} ORDER BY {orderList} LIMIT {fetchLimit};"
            };

            var rows = new Dictionary<string, RowSnapshot>(StringComparer.Ordinal);
            var totalRead = 0;
            var truncated = false;
            var duplicates = 0;

            await using var reader = await command.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                if (totalRead >= maxRows)
                {
                    truncated = true;
                    break;
                }
                totalRead++;

                var values = new Dictionary<string, object?>(StringComparer.Ordinal);
                var keyValues = new Dictionary<string, object?>(StringComparer.Ordinal);
                for (var i = 0; i < selectedPairs.Count; i++)
                {
                    var normalized = NormalizeValue(reader.IsDBNull(i) ? null : reader.GetValue(i));
                    var displayName = selectedPairs[i].DisplayName;
                    values[displayName] = normalized;
                    if (i < keyPairs.Count)
                        keyValues[displayName] = normalized;
                }

                var canonicalKey = BuildCanonicalKey(keyPairs, keyValues);
                if (!rows.TryAdd(canonicalKey, new RowSnapshot(values, keyValues)))
                {
                    duplicates++;
                }
            }

            return (rows, totalRead, truncated, duplicates);
        }
    }

    private static (List<ColumnPair> Common, List<string> SourceOnly, List<string> TargetOnly) MatchColumns(
        SchemaTableInfo source,
        SchemaTableInfo target)
    {
        var targetExact = target.Columns.ToDictionary(c => c.Name, c => c.Name, StringComparer.Ordinal);
        var targetCi = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var col in target.Columns) targetCi.TryAdd(col.Name, col.Name);

        var common = new List<ColumnPair>();
        var sourceOnly = new List<string>();
        var matchedTarget = new HashSet<string>(StringComparer.Ordinal);

        foreach (var col in source.Columns)
        {
            if (targetExact.TryGetValue(col.Name, out var exactMatch))
            {
                common.Add(new(col.Name, col.Name, exactMatch));
                matchedTarget.Add(exactMatch);
            }
            else if (targetCi.TryGetValue(col.Name, out var ciMatch) && !matchedTarget.Contains(ciMatch))
            {
                common.Add(new(col.Name, col.Name, ciMatch));
                matchedTarget.Add(ciMatch);
            }
            else
            {
                sourceOnly.Add(col.Name);
            }
        }

        var targetOnly = target.Columns
            .Where(c => !matchedTarget.Contains(c.Name))
            .Select(c => c.Name)
            .ToList();

        return (common, sourceOnly, targetOnly);
    }

    private static List<ColumnPair> ResolveKeyColumns(
        List<string>? requested,
        SchemaTableInfo source,
        SchemaTableInfo target,
        Dictionary<string, ColumnPair> pairByName)
    {
        if (requested is { Count: > 0 })
        {
            var result = new List<ColumnPair>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var col in requested)
            {
                if (!pairByName.TryGetValue(col, out var pair))
                    throw new ArgumentException($"Key column '{col}' does not exist in both tables.");
                if (seen.Add(pair.DisplayName)) result.Add(pair);
            }
            return result;
        }

        var sourcePk = source.Columns
            .Where(c => c.IsPrimaryKey && pairByName.ContainsKey(c.Name))
            .Select(c => pairByName[c.Name])
            .ToList();
        if (sourcePk.Count > 0) return sourcePk;

        return target.Columns
            .Where(c => c.IsPrimaryKey && pairByName.ContainsKey(c.Name))
            .Select(c => pairByName[c.Name])
            .ToList();
    }

    private static List<ColumnPair> ResolveCompareColumns(
        List<string>? requested,
        List<ColumnPair> commonPairs,
        HashSet<string> keyNameSet,
        Dictionary<string, ColumnPair> pairByName)
    {
        if (requested is null || requested.Count == 0)
            return commonPairs.Where(p => !keyNameSet.Contains(p.DisplayName)).ToList();

        var result = new List<ColumnPair>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var col in requested)
        {
            if (!pairByName.TryGetValue(col, out var pair))
                throw new ArgumentException($"Column '{col}' does not exist in both tables.");
            if (!keyNameSet.Contains(pair.DisplayName) && seen.Add(pair.DisplayName))
                result.Add(pair);
        }
        return result;
    }

    private static SchemaTableInfo? FindTable(List<SchemaTableInfo> objects, string schema, string table)
    {
        return objects.FirstOrDefault(o =>
                string.Equals(o.Name, table, StringComparison.Ordinal) &&
                (string.IsNullOrEmpty(schema) || string.Equals(o.Schema, schema, StringComparison.Ordinal)))
            ?? objects.FirstOrDefault(o =>
                string.Equals(o.Name, table, StringComparison.OrdinalIgnoreCase) &&
                (string.IsNullOrEmpty(schema) || string.Equals(o.Schema, schema, StringComparison.OrdinalIgnoreCase)));
    }

    private static object? NormalizeValue(object? raw)
    {
        return raw switch
        {
            null or DBNull => null,
            byte[] bytes => "0x" + Convert.ToHexString(bytes),
            DateTime dt => dt.ToString("O", CultureInfo.InvariantCulture),
            DateTimeOffset dto => dto.ToString("O", CultureInfo.InvariantCulture),
            DateOnly d => d.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
            TimeOnly t => t.ToString("HH:mm:ss.FFFFFFF", CultureInfo.InvariantCulture),
            Guid g => g.ToString(),
            _ => raw
        };
    }

    private static string BuildCanonicalKey(List<ColumnPair> keyPairs, Dictionary<string, object?> keyValues)
    {
        var sb = new StringBuilder();
        foreach (var pair in keyPairs)
        {
            var val = keyValues[pair.DisplayName];
            if (val is null)
            {
                sb.Append("N;");
                continue;
            }
            var text = CanonicalScalar(val);
            sb.Append("V").Append(text.Length).Append(':').Append(text).Append(';');
        }
        return sb.ToString();
    }

    private static string CanonicalScalar(object value)
    {
        if (TryAsDecimal(value, out var dec))
            return dec.ToString("G29", CultureInfo.InvariantCulture);
        if (value is bool b)
            return b ? "true" : "false";
        return Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
    }

    private static bool ValuesEqual(object? left, object? right)
    {
        if (left is null && right is null) return true;
        if (left is null || right is null) return false;
        if (TryAsDecimal(left, out var lDec) && TryAsDecimal(right, out var rDec))
            return lDec == rDec;
        if (left is bool lBool && right is bool rBool)
            return lBool == rBool;
        return string.Equals(
            Convert.ToString(left, CultureInfo.InvariantCulture),
            Convert.ToString(right, CultureInfo.InvariantCulture),
            StringComparison.Ordinal);
    }

    private static bool TryAsDecimal(object value, out decimal result)
    {
        switch (value)
        {
            case sbyte v: result = v; return true;
            case byte v: result = v; return true;
            case short v: result = v; return true;
            case ushort v: result = v; return true;
            case int v: result = v; return true;
            case uint v: result = v; return true;
            case long v: result = v; return true;
            case ulong v: result = v; return true;
            case decimal v: result = v; return true;
            case float v when !float.IsNaN(v) && !float.IsInfinity(v):
                try { result = Convert.ToDecimal(v); return true; } catch { result = 0; return false; }
            case double v when !double.IsNaN(v) && !double.IsInfinity(v):
                try { result = Convert.ToDecimal(v); return true; } catch { result = 0; return false; }
            default:
                result = 0;
                return false;
        }
    }

    private static (string Sql, bool HasExecutable) BuildSyncSql(
        LoadedTable targetMeta,
        List<ColumnPair> selectedPairs,
        List<ColumnPair> keyPairs,
        List<DataRowDiff> differences,
        int missingInTarget,
        int different,
        int onlyInTarget,
        bool truncated,
        bool hasDuplicates)
    {
        var provider = targetMeta.Provider;
        var schemaName = provider.Kind == DatabaseKind.MySql && !string.IsNullOrWhiteSpace(targetMeta.EffectiveDatabase)
            ? targetMeta.EffectiveDatabase
            : targetMeta.Table.Schema;
        var qualified = provider.FormatQualifiedTable(schemaName, targetMeta.Table.Name);
        var pairByDisplay = selectedPairs.ToDictionary(p => p.DisplayName, StringComparer.Ordinal);

        var lines = new List<string>
        {
            "-- Review this data sync preview carefully before running it against the target database.",
            "-- Missing rows generate INSERTs and changed rows generate UPDATEs. Target-only DELETEs stay commented out."
        };
        if (truncated)
            lines.Add("-- NOTE: One or both tables exceeded the comparison row limit; only the loaded slice is shown.");
        if (hasDuplicates)
            lines.Add("-- WARNING: Duplicate match keys were detected; review WHERE clauses before running.");

        var executable = 0;
        var colList = string.Join(", ", selectedPairs.Select(p => provider.QuoteIdentifier(p.TargetColumn)));

        foreach (var diff in differences)
        {
            if (diff.Kind == "missing-in-target" && diff.SourceValues is not null)
            {
                var vals = string.Join(", ", selectedPairs.Select(p => FormatSqlLiteral(diff.SourceValues[p.DisplayName], provider.Kind)));
                lines.Add($"INSERT INTO {qualified} ({colList}) VALUES ({vals});");
                executable++;
            }
            else if (diff.Kind == "different" && diff.SourceValues is not null && diff.ChangedColumns.Count > 0)
            {
                var sets = string.Join(", ", diff.ChangedColumns.Select(colName =>
                {
                    var targetCol = pairByDisplay[colName].TargetColumn;
                    return $"{provider.QuoteIdentifier(targetCol)} = {FormatSqlLiteral(diff.SourceValues[colName], provider.Kind)}";
                }));
                var where = BuildKeyWhereClause(provider, keyPairs, diff.KeyValues);
                lines.Add($"UPDATE {qualified} SET {sets} WHERE {where};");
                executable++;
            }
            else if (diff.Kind == "only-in-target")
            {
                var where = BuildKeyWhereClause(provider, keyPairs, diff.KeyValues);
                lines.Add($"-- DELETE FROM {qualified} WHERE {where};");
            }
        }

        if (missingInTarget + different + onlyInTarget > differences.Count)
            lines.Add($"-- Preview capped at {differences.Count} differing rows.");

        return (string.Join("\n", lines), executable > 0);
    }

    private static string BuildKeyWhereClause(
        IDatabaseProvider provider,
        List<ColumnPair> keyPairs,
        Dictionary<string, object?> keyValues)
    {
        return string.Join(" AND ", keyPairs.Select(pair =>
        {
            var col = provider.QuoteIdentifier(pair.TargetColumn);
            var val = keyValues[pair.DisplayName];
            return val is null ? $"{col} IS NULL" : $"{col} = {FormatSqlLiteral(val, provider.Kind)}";
        }));
    }

    private static string FormatSqlLiteral(object? value, DatabaseKind kind)
    {
        if (value is null) return "NULL";
        if (value is bool b)
        {
            return kind switch
            {
                DatabaseKind.Postgres => b ? "TRUE" : "FALSE",
                DatabaseKind.Firebird => b ? "TRUE" : "FALSE",
                _ => b ? "1" : "0"
            };
        }
        if (TryAsDecimal(value, out var dec))
            return dec.ToString("G29", CultureInfo.InvariantCulture);
        var text = Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
        var escaped = text.Replace("'", "''");
        return kind == DatabaseKind.SqlServer ? $"N'{escaped}'" : $"'{escaped}'";
    }

    private static ConnectionConfig FindConnection(ProjectManifest project, string connectionId)
        => project.Connections.FirstOrDefault(c => c.Id == connectionId)
            ?? throw new KeyNotFoundException("A selected connection no longer exists.");
}
