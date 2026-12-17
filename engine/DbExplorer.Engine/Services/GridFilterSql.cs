
using System.Globalization;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;

namespace DbExplorer.Engine.Services;

internal static class GridFilterSql
{
    public static string? WrapSource(string sql, DatabaseKind kind)
    {
        var inner = sql.Trim().TrimEnd(';').TrimEnd();
        if (kind == DatabaseKind.Firebird)
        {
            var tokens = SqlDialectLexer.TokenizeTopLevelWords(inner, kind);
            if (tokens.Count == 0 || tokens[0].Text.Equals("WITH", StringComparison.OrdinalIgnoreCase)) return null;
        }
        if (kind == DatabaseKind.SqlServer)
        {
            if (!QueryExecutionService.CanWrapInSqlServerDerivedTable(inner)) return null;
            var tokens = SqlDialectLexer.TokenizeTopLevelWords(inner, kind);
            var words = tokens.Select(t => t.Text).ToHashSet(StringComparer.OrdinalIgnoreCase);
            if (words.Overlaps(["OPTION", "FOR"])) return null;
            if (!words.Overlaps(["TOP", "OFFSET", "FETCH"]))
            {
                for (var i = 0; i < tokens.Count - 1; i++)
                {
                    if (!tokens[i].Text.Equals("ORDER", StringComparison.OrdinalIgnoreCase) ||
                        !tokens[i + 1].Text.Equals("BY", StringComparison.OrdinalIgnoreCase)) continue;
                    inner = inner[..tokens[i].StartIndex].TrimEnd();
                    break;
                }
            }
        }

        // The line break keeps a trailing SQL comment inside the wrapped query.
        return $"SELECT * FROM ({inner}\n) dbexp_filtered";
    }

    public static string Apply(string source, IDatabaseProvider provider, List<ResultFilter> filters,
        List<(string Name, object Value)> parameters)
    {
        if (filters.Count > 8) throw new ArgumentException("Use at most eight column filters.");
        var clauses = new List<string>();
        var parameterIndex = 0;
        foreach (var filter in filters)
        {
            if (string.IsNullOrWhiteSpace(filter.Column) || filter.Column.Length > 256 || filter.Column.Contains('\0'))
                throw new ArgumentException("Choose a valid result column to filter.");
            var identifier = provider.QuoteIdentifier(filter.Column);
            if (filter.Operator is "is-null" or "is-not-null")
            {
                clauses.Add($"{identifier} IS {(filter.Operator == "is-null" ? "" : "NOT ")}NULL");
                continue;
            }
            if (filter.Operator is not ("equals" or "contains") || filter.Value is null || filter.Value.Length > 2_048)
                throw new ArgumentException("Choose a filter operator and a value of at most 2,048 characters.");

            string parameter;
            do { parameter = provider.ParameterName(parameterIndex++); }
            while (source.Contains(parameter, StringComparison.OrdinalIgnoreCase));

            if (filter.Operator == "equals" &&
                string.Equals(filter.ValueType, "number", StringComparison.OrdinalIgnoreCase) &&
                TryParseNumericFilterValue(filter.Value, provider.Kind, out var numericValue))
            {
                clauses.Add($"{identifier} = {parameter}");
                parameters.Add((parameter, numericValue));
                continue;
            }

            var cast = provider.Kind switch
            {
                DatabaseKind.SqlServer => "nvarchar(max)",
                DatabaseKind.MySql => "char",
                DatabaseKind.Firebird => "varchar(8191)",
                _ => "text"
            };
            var expression = $"CAST({identifier} AS {cast})";
            if (filter.Operator == "equals")
            {
                clauses.Add($"{expression} = {parameter}");
                parameters.Add((parameter, filter.Value));
            }
            else
            {
                var value = filter.Value.Replace("!", "!!").Replace("%", "!%").Replace("_", "!_");
                if (provider.Kind == DatabaseKind.SqlServer) value = value.Replace("[", "![");
                if (provider.Kind == DatabaseKind.Firebird)
                {
                    // Firebird rejects untyped parameters inside scalar functions such as LOWER(@p0).
                    clauses.Add($"LOWER({expression}) LIKE {parameter} ESCAPE '!'");
                    parameters.Add((parameter, $"%{value.ToLowerInvariant()}%"));
                }
                else
                {
                    clauses.Add($"LOWER({expression}) LIKE LOWER({parameter}) ESCAPE '!'");
                    parameters.Add((parameter, $"%{value}%"));
                }
            }
        }
        return source + " WHERE " + string.Join(" AND ", clauses);
    }

    private static bool TryParseNumericFilterValue(string raw, DatabaseKind kind, out object value)
    {
        if (long.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var int64))
        {
            value = int64;
            return true;
        }
        // Microsoft.Data.Sqlite binds decimal parameters as TEXT, which fails numeric equality against REAL columns.
        if (kind != DatabaseKind.Sqlite &&
            decimal.TryParse(raw, NumberStyles.Number, CultureInfo.InvariantCulture, out var dec))
        {
            value = dec;
            return true;
        }
        if (double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var dbl) && double.IsFinite(dbl))
        {
            value = dbl;
            return true;
        }
        value = raw;
        return false;
    }
}
