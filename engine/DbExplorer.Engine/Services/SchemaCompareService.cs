
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;

namespace DbExplorer.Engine.Services;

public sealed record SchemaEndpoint(string ConnectionId, string? Database);
public sealed record SchemaCompareRequest(SchemaEndpoint Source, SchemaEndpoint Target);
public sealed record SchemaDifference(string Name, string Kind, List<string> Details, string? SourceDdl, string? TargetDdl);
public sealed record SchemaComparison(List<SchemaDifference> Differences, string MigrationSql, bool HasExecutableSql);

public sealed partial class SchemaCompareService(ProjectService projects, QueryExecutionService queries)
{
    private sealed record ObjectDefinition(SchemaTableInfo Table, string? Sql, string? Error);

    public async Task<SchemaComparison> CompareAsync(string projectId, SchemaCompareRequest request, CancellationToken ct)
    {
        var project = projects.GetProject(projectId);
        var source = FindConnection(project, request.Source);
        var target = FindConnection(project, request.Target);
        if (source.Kind != target.Kind) throw new ArgumentException("Choose two databases that use the same provider.");
        if (source.Id == target.Id &&
            QueryExecutionService.ResolveEffectiveDatabase(source, request.Source.Database) ==
            QueryExecutionService.ResolveEffectiveDatabase(target, request.Target.Database))
            throw new ArgumentException("Choose a different target database.");

        var (sourceProvider, desired) = await ReadSnapshot(project, source, request.Source.Database, ct);
        var (_, existing) = await ReadSnapshot(project, target, request.Target.Database, ct);
        var differences = new List<SchemaDifference>();
        var creations = new List<(string Name, ObjectDefinition Definition)>();
        var additions = new List<string>();
        foreach (var key in desired.Keys.Union(existing.Keys).OrderBy(k => k.Schema, StringComparer.Ordinal).ThenBy(k => k.Name, StringComparer.Ordinal))
        {
            desired.TryGetValue(key, out var from);
            existing.TryGetValue(key, out var to);
            var name = key.Schema.Length == 0 ? key.Name : $"{key.Schema}.{key.Name}";
            if (from is null)
            {
                differences.Add(new(name, "Target only", ["This object will be kept."], null, to!.Sql));
                continue;
            }
            if (to is null)
            {
                List<string> details = [from.Error is null ? "Create this object in the target." : $"Source DDL unavailable: {from.Error}"];
                differences.Add(new(name, "Missing from target", details, from.Sql, null));
                if (from.Sql is not null) creations.Add((name, from));
                continue;
            }

            var changes = DescribeChanges(from.Table, to.Table);
            if (from.Error is not null) changes.Add($"Source DDL unavailable: {from.Error}");
            if (to.Error is not null) changes.Add($"Target DDL unavailable: {to.Error}");
            if (from.Error is null && to.Error is null && NormalizeSql(from.Sql) != NormalizeSql(to.Sql)) changes.Add("Object definition differs.");
            if (changes.Count == 0) continue;
            var columnAdds = PreviewColumnAdds(sourceProvider, from, to, request.Target.Database ?? target.Database);
            additions.AddRange(columnAdds);
            if (columnAdds.Count > 0) changes.Add("The migration preview includes simple nullable column additions.");
            differences.Add(new(name, "Different", changes, from.Sql, to.Sql));
        }

        var script = new List<string>
        {
            "-- Review this preview and its database dependencies before running it.",
            "-- Additive changes only. Existing constraints, data types, and target-only objects stay in place."
        };
        foreach (var difference in differences.Where(d => d.Kind != "Missing from target"))
        {
            var name = Comment(difference.Name);
            script.Add(difference.Kind == "Target only"
                ? $"-- Keep {name}. It exists only in the target."
                : $"-- Review remaining differences in {name} against the source and target definitions.");
        }

        // Add independent tables first. Dependencies, views and provider-specific objects stay available for review.
        var runnable = new List<string>();
        foreach (var (name, definition) in creations)
        {
            if (CanPreviewCreate(sourceProvider.Kind, definition))
                runnable.Add(definition.Sql!);
            else
                script.Add($"-- Review {Comment(name)} and its dependencies in the source DDL before creating it.");
        }
        foreach (var difference in differences.Where(d => d.Kind == "Missing from target" && d.SourceDdl is null))
            script.Add($"-- Review {Comment(difference.Name)}. Its source definition could not be scripted.");

        runnable.AddRange(additions);
        var separator = sourceProvider.Kind == DatabaseKind.SqlServer ? "\n\nGO\n\n" : "\n\n";
        if (runnable.Count > 0) script.Add("\n" + string.Join(separator, runnable));
        return new(differences, string.Join("\n", script), runnable.Count > 0);
    }

    private async Task<(IDatabaseProvider Provider, Dictionary<(string Schema, string Name), ObjectDefinition> Objects)> ReadSnapshot(
        ProjectManifest project, ConnectionConfig config, string? database, CancellationToken ct)
    {
        var (connection, provider, tunnel) = await queries.OpenConnectionAsync(project, config, ct, database);
        using (tunnel)
        await using (connection)
        {
            var snapshot = await provider.IntrospectSchemaAsync(connection, config, ct);
            var definitions = new Dictionary<(string, string), ObjectDefinition>();
            foreach (var table in snapshot.Objects)
            {
                ct.ThrowIfCancellationRequested();
                var key = (provider.Kind is DatabaseKind.MySql or DatabaseKind.Sqlite or DatabaseKind.Firebird ? "" : table.Schema, table.Name);
                try
                {
                    var sql = await DatabaseObjectService.GetDdlAsync(connection, provider, new(database, table.Schema, table.Name), ct);
                    if (provider.Kind == DatabaseKind.MySql && table.ObjectType == "TABLE") sql = MySqlCounterPattern().Replace(sql, "");
                    definitions.Add(key, new(table, sql.Trim(), null));
                }
                catch (Exception ex) when (!ct.IsCancellationRequested)
                {
                    definitions.Add(key, new(table, null, ex.GetBaseException().Message));
                }
            }
            return (provider, definitions);
        }
    }

    private static List<string> DescribeChanges(SchemaTableInfo source, SchemaTableInfo target)
    {
        var details = new List<string>();
        if (source.ObjectType != target.ObjectType) details.Add($"Source is a {source.ObjectType}; target is a {target.ObjectType}.");
        var columns = target.Columns.ToDictionary(c => c.Name, StringComparer.Ordinal);
        foreach (var c in source.Columns)
        {
            if (!columns.Remove(c.Name, out var match)) details.Add($"Missing column {c.Name} ({c.DataType}).");
            else if (c != match) details.Add($"Column {c.Name} differs ({ColumnDescription(match)} → {ColumnDescription(c)}).");
        }
        details.AddRange(columns.Keys.Select(name => $"Target-only column {name}."));
        return details;
    }

    private static string ColumnDescription(SchemaColumnInfo column)
        => $"{column.DataType}{(column.IsNullable ? " NULL" : " NOT NULL")}"
            + (column.IsPrimaryKey ? " PRIMARY KEY" : "") + (column.IsAutoIncrement ? " GENERATED" : "")
            + (column.DefaultValue is null ? "" : $" DEFAULT {column.DefaultValue}");

    private static List<string> PreviewColumnAdds(IDatabaseProvider provider, ObjectDefinition from, ObjectDefinition to, string? targetDatabase)
    {
        if (from.Error is not null || to.Error is not null ||
            from.Table.ObjectType != "TABLE" || to.Table.ObjectType != "TABLE") return [];
        var existing = to.Table.Columns.Select(c => c.Name).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var columns = from.Table.Columns.Where(c => !existing.Contains(c.Name) && c.IsNullable &&
            !c.IsPrimaryKey && !c.IsAutoIncrement && c.DefaultValue is null && SimpleTypePattern().IsMatch(c.DataType) &&
            !from.Table.ForeignKeys.Any(fk => fk.ColumnName == c.Name));
        var schema = provider.Kind == DatabaseKind.MySql && !string.IsNullOrWhiteSpace(targetDatabase)
            ? targetDatabase : to.Table.Schema;
        var qualified = provider.FormatQualifiedTable(schema, to.Table.Name);
        var nullability = provider.Kind == DatabaseKind.SqlServer ? " NULL" : "";
        return columns.Select(c =>
            $"ALTER TABLE {qualified} ADD {provider.QuoteIdentifier(c.Name)} {c.DataType}{nullability};").ToList();
    }

    private static bool CanPreviewCreate(DatabaseKind kind, ObjectDefinition definition)
    {
        if (definition.Table.ObjectType != "TABLE" || definition.Table.ForeignKeys.Count > 0 || kind == DatabaseKind.Firebird)
            return false;
        var ddl = SqlDialectLexer.StripCommentsAndLiterals(definition.Sql!, kind);
        return !DependencyPattern().IsMatch(ddl);
    }

    private static string? NormalizeSql(string? sql) => sql?.Replace("\r\n", "\n").Replace('\r', '\n').Trim();

    private static string Comment(string text) => text.Replace('\r', ' ').Replace('\n', ' ');

    private static ConnectionConfig FindConnection(ProjectManifest project, SchemaEndpoint endpoint)
        => project.Connections.FirstOrDefault(c => c.Id == endpoint.ConnectionId)
            ?? throw new KeyNotFoundException("A selected connection no longer exists.");

    [GeneratedRegex(@"^(?:BIGINT|SMALLINT|TINYINT|INT|INTEGER|BIT|BOOLEAN|TEXT|DATE|DOUBLE PRECISION|REAL)$", RegexOptions.IgnoreCase)]
    private static partial Regex SimpleTypePattern();

    [GeneratedRegex(@"\b(?:REFERENCES|INHERITS|PARTITION|TRIGGER|NEXTVAL|FOREIGN|VIRTUAL|TABLESPACE)\b", RegexOptions.IgnoreCase)]
    private static partial Regex DependencyPattern();

    [GeneratedRegex(@"\s+AUTO_INCREMENT=\d+(?=[^)]*$)", RegexOptions.IgnoreCase)]
    private static partial Regex MySqlCounterPattern();
}
