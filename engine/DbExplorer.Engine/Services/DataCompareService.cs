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
    string Kind, // "missing-in-target" | "only-in-target" | "different" | "inconclusive"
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
    int InconclusiveRowCount,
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
        Dictionary<string, object?> RawValues,
        Dictionary<string, object?> DisplayValues,
        Dictionary<string, object?> RawKeyValues,
        Dictionary<string, object?> DisplayKeyValues
    );

    private sealed record InternalDiff(
        string Kind,
        RowSnapshot? Source,
        RowSnapshot? Target,
        List<string> ChangedColumns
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
        var internalDiffs = new List<InternalDiff>();
        var matching = 0;
        var missingInTarget = 0;
        var onlyInTarget = 0;
        var different = 0;
        var inconclusive = 0;

        foreach (var canonicalKey in allKeys)
        {
            var inSource = sourceRows.TryGetValue(canonicalKey, out var srcRow);
            var inTarget = targetRows.TryGetValue(canonicalKey, out var tgtRow);

            if (inSource && !inTarget)
            {
                if (targetTruncated)
                {
                    inconclusive++;
                    if (internalDiffs.Count < MaxReturnedDiffs)
                        internalDiffs.Add(new("inconclusive", srcRow, null, []));
                }
                else
                {
                    missingInTarget++;
                    if (internalDiffs.Count < MaxReturnedDiffs)
                        internalDiffs.Add(new("missing-in-target", srcRow, null, []));
                }
                continue;
            }
            if (!inSource && inTarget)
            {
                if (sourceTruncated)
                {
                    inconclusive++;
                    if (internalDiffs.Count < MaxReturnedDiffs)
                        internalDiffs.Add(new("inconclusive", null, tgtRow, []));
                }
                else
                {
                    onlyInTarget++;
                    if (internalDiffs.Count < MaxReturnedDiffs)
                        internalDiffs.Add(new("only-in-target", null, tgtRow, []));
                }
                continue;
            }

            var changedCols = new List<string>();
            foreach (var col in comparePairs)
            {
                if (!ValuesEqual(srcRow!.RawValues[col.DisplayName], tgtRow!.RawValues[col.DisplayName]))
                    changedCols.Add(col.DisplayName);
            }

            if (changedCols.Count == 0)
            {
                matching++;
            }
            else
            {
                different++;
                if (internalDiffs.Count < MaxReturnedDiffs)
                    internalDiffs.Add(new("different", srcRow, tgtRow, changedCols));
            }
        }

        var hasDuplicates = sourceDupes > 0 || targetDupes > 0;
        var (syncSql, hasExecutableSql) = BuildSyncSql(
            targetMeta,
            selectedPairs,
            keyPairs,
            internalDiffs,
            missingInTarget,
            different,
            onlyInTarget,
            inconclusive,
            sourceTruncated || targetTruncated,
            hasDuplicates);

        var publicDiffs = internalDiffs.Select(d => new DataRowDiff(
            Kind: d.Kind,
            KeyValues: (d.Source ?? d.Target)!.DisplayKeyValues,
            SourceValues: d.Source?.DisplayValues,
            TargetValues: d.Target?.DisplayValues,
            ChangedColumns: d.ChangedColumns
        )).ToList();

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
            InconclusiveRowCount: inconclusive,
            DuplicateSourceKeys: sourceDupes,
            DuplicateTargetKeys: targetDupes,
            SourceTruncated: sourceTruncated,
            TargetTruncated: targetTruncated,
            Differences: publicDiffs,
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
                    var boundaryKeys = new Dictionary<string, object?>(StringComparer.Ordinal);
                    for (var i = 0; i < keyPairs.Count; i++)
                        boundaryKeys[keyPairs[i].DisplayName] = NormalizeRawValue(reader.IsDBNull(i) ? null : reader.GetValue(i));
                    if (rows.ContainsKey(BuildCanonicalKey(keyPairs, boundaryKeys)))
                        duplicates++;
                    break;
                }
                totalRead++;

                var rawValues = new Dictionary<string, object?>(StringComparer.Ordinal);
                var displayValues = new Dictionary<string, object?>(StringComparer.Ordinal);
                var rawKeyValues = new Dictionary<string, object?>(StringComparer.Ordinal);
                var displayKeyValues = new Dictionary<string, object?>(StringComparer.Ordinal);
                for (var i = 0; i < selectedPairs.Count; i++)
                {
                    var raw = NormalizeRawValue(reader.IsDBNull(i) ? null : reader.GetValue(i));
                    var display = ToDisplayValue(raw);
                    var displayName = selectedPairs[i].DisplayName;
                    rawValues[displayName] = raw;
                    displayValues[displayName] = display;
                    if (i < keyPairs.Count)
                    {
                        rawKeyValues[displayName] = raw;
                        displayKeyValues[displayName] = display;
                    }
                }

                var canonicalKey = BuildCanonicalKey(keyPairs, rawKeyValues);
                if (!rows.TryAdd(canonicalKey, new RowSnapshot(rawValues, displayValues, rawKeyValues, displayKeyValues)))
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

    private static object? NormalizeRawValue(object? raw)
    {
        return raw switch
        {
            null or DBNull => null,
            byte[] bytes => bytes,
            DateTime dt => dt.ToString("O", CultureInfo.InvariantCulture),
            DateTimeOffset dto => dto.ToString("O", CultureInfo.InvariantCulture),
            DateOnly d => d.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
            TimeOnly t => t.ToString("HH:mm:ss.FFFFFFF", CultureInfo.InvariantCulture),
            Guid g => g.ToString(),
            _ => raw
        };
    }

    private static object? ToDisplayValue(object? raw)
    {
        return raw switch
        {
            null => null,
            byte[] bytes => "0x" + Convert.ToHexString(bytes),
            double d when double.IsNaN(d) || double.IsInfinity(d) => d.ToString(CultureInfo.InvariantCulture),
            float f when float.IsNaN(f) || float.IsInfinity(f) => f.ToString(CultureInfo.InvariantCulture),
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
            if (val is byte[] bytes)
            {
                var hex = Convert.ToHexString(bytes);
                sb.Append('B').Append(hex.Length).Append(':').Append(hex).Append(';');
                continue;
            }
            var text = CanonicalScalar(val);
            sb.Append('V').Append(text.Length).Append(':').Append(text).Append(';');
        }
        return sb.ToString();
    }

    private static string CanonicalScalar(object value)
    {
        if (TryAsExactDecimal(value, out var dec))
            return dec.ToString("G29", CultureInfo.InvariantCulture);
        if (TryAsDouble(value, out var dbl))
        {
            if (dbl == 0.0) return "0";
            if (TryDoubleToExactDecimal(dbl, out var exactDec))
                return exactDec.ToString("G29", CultureInfo.InvariantCulture);
            return dbl.ToString("R", CultureInfo.InvariantCulture);
        }
        if (value is bool b)
            return b ? "true" : "false";
        return Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
    }

    internal static bool ValuesEqual(object? left, object? right)
    {
        if (left is null && right is null) return true;
        if (left is null || right is null) return false;

        if (left is byte[] lb && right is byte[] rb)
            return lb.AsSpan().SequenceEqual(rb);
        if (left is byte[] || right is byte[])
            return false;

        if (TryAsExactDecimal(left, out var lDec) && TryAsExactDecimal(right, out var rDec))
            return lDec == rDec;

        if (TryAsDouble(left, out var lDbl) && TryAsDouble(right, out var rDbl))
        {
            if (double.IsNaN(lDbl) && double.IsNaN(rDbl)) return true;
            return lDbl == rDbl;
        }

        if (TryAsDouble(left, out var d1) && TryAsExactDecimal(right, out var m2))
            return DoubleEqualsDecimal(d1, m2);
        if (TryAsExactDecimal(left, out var m1) && TryAsDouble(right, out var d2))
            return DoubleEqualsDecimal(d2, m1);

        if (left is bool lBool && right is bool rBool)
            return lBool == rBool;

        return string.Equals(
            Convert.ToString(left, CultureInfo.InvariantCulture),
            Convert.ToString(right, CultureInfo.InvariantCulture),
            StringComparison.Ordinal);
    }

    private static bool DoubleEqualsDecimal(double d, decimal m)
    {
        if (d == 0.0) return m == 0m;
        return TryDoubleToExactDecimal(d, out var dm) && dm == m;
    }

    private static bool TryDoubleToExactDecimal(double d, out decimal result)
    {
        result = 0m;
        if (!double.IsFinite(d)) return false;
        if (d < (double)decimal.MinValue || d > (double)decimal.MaxValue) return false;
        try
        {
            var candidate = (decimal)d;
            if ((double)candidate != d) return false;
            result = candidate;
            return true;
        }
        catch (OverflowException)
        {
            return false;
        }
    }

    private static bool TryAsExactDecimal(object value, out decimal result)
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
            default:
                result = 0;
                return false;
        }
    }

    private static bool TryAsDouble(object value, out double result)
    {
        switch (value)
        {
            case float v: result = v; return true;
            case double v: result = v; return true;
            default:
                result = 0;
                return false;
        }
    }

    private static (string Sql, bool HasExecutable) BuildSyncSql(
        LoadedTable targetMeta,
        List<ColumnPair> selectedPairs,
        List<ColumnPair> keyPairs,
        List<InternalDiff> differences,
        int missingInTarget,
        int different,
        int onlyInTarget,
        int inconclusive,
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
        {
            lines.Add("-- NOTE: One or both tables exceeded the comparison row limit; only confirmed matched rows are included.");
            if (inconclusive > 0)
                lines.Add($"-- {inconclusive} unmatched row(s) on the truncated slice were marked inconclusive and omitted from Sync SQL.");
        }
        if (hasDuplicates)
        {
            lines.Add("-- BLOCKED: Duplicate match keys were detected on the selected key column(s).");
            lines.Add("-- Executable sync SQL is suppressed because non-unique keys can match multiple target rows.");
            lines.Add("-- Choose a unique key column set to generate executable INSERT/UPDATE statements.");
            return (string.Join("\n", lines), false);
        }

        var colList = string.Join(", ", selectedPairs.Select(p => provider.QuoteIdentifier(p.TargetColumn)));
        var insertsExplicitIdentity = NeedsSqlServerIdentityInsert(provider.Kind, targetMeta.Table, selectedPairs.Select(p => p.TargetColumn));

        var insertStatements = new List<string>();
        var updateStatements = new List<string>();
        var deleteComments = new List<string>();

        foreach (var diff in differences)
        {
            if (diff.Kind == "missing-in-target" && diff.Source is not null)
            {
                var vals = string.Join(", ", selectedPairs.Select(p => FormatSqlLiteral(diff.Source.RawValues[p.DisplayName], provider.Kind)));
                insertStatements.Add($"INSERT INTO {qualified} ({colList}) VALUES ({vals});");
            }
            else if (diff.Kind == "different" && diff.Source is not null && diff.ChangedColumns.Count > 0)
            {
                var sets = string.Join(", ", diff.ChangedColumns.Select(colName =>
                {
                    var targetCol = pairByDisplay[colName].TargetColumn;
                    return $"{provider.QuoteIdentifier(targetCol)} = {FormatSqlLiteral(diff.Source.RawValues[colName], provider.Kind)}";
                }));
                var where = BuildKeyWhereClause(provider, keyPairs, diff.Source.RawKeyValues);
                updateStatements.Add($"UPDATE {qualified} SET {sets} WHERE {where};");
            }
            else if (diff.Kind == "only-in-target" && diff.Target is not null)
            {
                var where = BuildKeyWhereClause(provider, keyPairs, diff.Target.RawKeyValues);
                deleteComments.Add($"-- DELETE FROM {qualified} WHERE {where};");
            }
        }

        if (insertStatements.Count > 0)
        {
            if (insertsExplicitIdentity)
            {
                lines.Add("-- Target table contains an IDENTITY column; SET IDENTITY_INSERT requires ALTER permission on the target table.");
                lines.Add($"SET IDENTITY_INSERT {qualified} ON;");
            }
            lines.AddRange(insertStatements);
            if (insertsExplicitIdentity)
            {
                lines.Add($"SET IDENTITY_INSERT {qualified} OFF;");
            }
        }

        lines.AddRange(updateStatements);
        lines.AddRange(deleteComments);

        if (missingInTarget + different + onlyInTarget + inconclusive > differences.Count)
            lines.Add($"-- Preview capped at {differences.Count} differing rows.");

        var executable = insertStatements.Count + updateStatements.Count;
        return (string.Join("\n", lines), executable > 0);
    }

    internal static bool NeedsSqlServerIdentityInsert(
        DatabaseKind kind,
        SchemaTableInfo targetTable,
        IEnumerable<string> insertedColumns)
    {
        if (kind != DatabaseKind.SqlServer) return false;
        var autoInc = targetTable.Columns
            .Where(c => c.IsAutoIncrement)
            .Select(c => c.Name)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        return insertedColumns.Any(autoInc.Contains);
    }

    internal static string WrapSqlServerIdentityInsert(string qualifiedTable, IReadOnlyList<string> insertStatements)
    {
        var lines = new List<string>
        {
            "-- Target table contains an IDENTITY column; SET IDENTITY_INSERT requires ALTER permission on the target table.",
            $"SET IDENTITY_INSERT {qualifiedTable} ON;"
        };
        lines.AddRange(insertStatements);
        lines.Add($"SET IDENTITY_INSERT {qualifiedTable} OFF;");
        return string.Join("\n", lines);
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

    internal static string FormatSqlLiteral(object? value, DatabaseKind kind)
    {
        if (value is null) return "NULL";
        if (value is byte[] bytes)
        {
            var hex = Convert.ToHexString(bytes);
            return kind switch
            {
                DatabaseKind.SqlServer => hex.Length == 0 ? "0x" : $"0x{hex}",
                DatabaseKind.Postgres => $"decode('{hex}', 'hex')",
                _ => $"X'{hex}'"
            };
        }
        if (value is bool b)
        {
            return kind switch
            {
                DatabaseKind.Postgres => b ? "TRUE" : "FALSE",
                DatabaseKind.Firebird => b ? "TRUE" : "FALSE",
                _ => b ? "1" : "0"
            };
        }
        if (TryAsExactDecimal(value, out var dec))
            return dec.ToString("G29", CultureInfo.InvariantCulture);
        if (value is float f)
            return float.IsFinite(f) ? f.ToString("R", CultureInfo.InvariantCulture) : $"'{f.ToString(CultureInfo.InvariantCulture)}'";
        if (value is double d)
            return double.IsFinite(d) ? d.ToString("R", CultureInfo.InvariantCulture) : $"'{d.ToString(CultureInfo.InvariantCulture)}'";

        var text = Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
        if (kind == DatabaseKind.MySql && (text.Contains('\\') || text.Contains('\0')))
        {
            var utf8Hex = Convert.ToHexString(Encoding.UTF8.GetBytes(text));
            return $"CONVERT(X'{utf8Hex}' USING utf8mb4)";
        }
        var escaped = text.Replace("'", "''");
        return kind == DatabaseKind.SqlServer ? $"N'{escaped}'" : $"'{escaped}'";
    }

    private static ConnectionConfig FindConnection(ProjectManifest project, string connectionId)
        => project.Connections.FirstOrDefault(c => c.Id == connectionId)
            ?? throw new KeyNotFoundException("A selected connection no longer exists.");
}
