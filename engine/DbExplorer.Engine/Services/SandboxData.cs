
using System.Data.Common;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;

namespace DbExplorer.Engine.Services;

public sealed record SandboxDataRequest(string? Database, string Schema, string Table, int Count, int Seed, string? PreviewHash = null);
public sealed record SandboxDataPreview(string[] Columns, List<string?[]> Sample, List<string> Notes,
    int Count, string PreviewHash, bool CanInsert);

public sealed partial class CsvImportService
{
    private sealed record SandboxPlan(Column[] Columns, List<(long Line, object[] Values)> Data, SandboxDataPreview Preview);

    public async Task<SandboxDataPreview> PreviewSandboxAsync(string projectId, string connectionId, SandboxDataRequest request, CancellationToken ct)
        => (await RunSandboxAsync(projectId, connectionId, request, insert: false, ct)).Preview;

    public async Task<int> InsertSandboxAsync(string projectId, string connectionId, SandboxDataRequest request, CancellationToken ct)
        => (await RunSandboxAsync(projectId, connectionId, request, insert: true, ct)).Data.Count;

    private async Task<SandboxPlan> RunSandboxAsync(string projectId, string connectionId,
        SandboxDataRequest request, bool insert, CancellationToken ct)
    {
        var (project, config) = Resolve(projectId, connectionId);
        ConnectionSafeguards.RequireWritable(config);
        if (config.Environment is not (ConnectionEnvironment.Development or ConnectionEnvironment.Test))
            throw new ReadOnlyConnectionException("Test data generation requires a writable Development or Test connection.");
        if (request.Count is < 1 or > 200) throw new ArgumentException("Choose between 1 and 200 test rows.");

        var (connection, provider, tunnel) = await queries.OpenConnectionAsync(project, config, ct, request.Database);
        using (tunnel)
        await using (connection)
        {
            if (provider.Kind is DatabaseKind.MySql or DatabaseKind.Postgres)
                await RequireTransactionalTableAsync(connection, provider.Kind, new(request.Database, request.Schema, request.Table, ""), ct);
            var catalog = await provider.IntrospectSchemaAsync(connection, config, ct);
            var table = catalog.Objects.SingleOrDefault(t => t.Schema == request.Schema && t.Name == request.Table && t.ObjectType == "TABLE")
                ?? throw new ArgumentException("Choose an existing table.");
            var plan = await BuildSandboxPlanAsync(connection, provider, table, request, ct);
            if (!insert) return plan;
            if (!plan.Preview.CanInsert) throw new ArgumentException("Resolve the preview issues before inserting.");
            if (request.PreviewHash != plan.Preview.PreviewHash)
                throw new ArgumentException("The test rows or schema changed. Preview the rows again before inserting.");
            await InsertRowsAsync(connection, provider, request.Schema, request.Table, plan.Columns, plan.Data, "Test row", ct);
            return plan;
        }
    }

    private static readonly string[] SampleFirstNames = ["Ada", "Grace", "Linus", "Evelyn", "Alan", "Katherine", "Sofia", "Noah"];
    private static readonly string[] SampleLastNames = ["Rivera", "Patel", "Chen", "Kim", "Okafor", "Singh", "Martin", "García"];
    private static readonly string[] SampleCities = ["Toronto", "Portland", "Oslo", "Melbourne", "Dublin", "Austin"];

    private static async Task<SandboxPlan> BuildSandboxPlanAsync(DbConnection connection, IDatabaseProvider provider,
        SchemaTableInfo table, SandboxDataRequest request, CancellationToken ct)
    {
        var columns = (await GetColumnsAsync(connection, provider, table, ct))
            .Where(c => !c.Schema.IsAutoIncrement && c.Schema.DefaultValue is null).ToList();
        var notes = new List<string>();
        var blocking = false;
        var foreign = new List<(string[] Columns, List<object[]> ParentRows)>();
        var fkColumns = new HashSet<string>(StringComparer.Ordinal);

        foreach (var group in table.ForeignKeys.GroupBy(fk => fk.Name))
        {
            var keys = group.ToArray();
            var mapped = keys.Select(k => k.ColumnName).ToArray();
            if (!mapped.Any(name => columns.Any(c => c.Schema.Name == name))) continue;

            if (mapped.Any(name => !columns.Any(c => c.Schema.Name == name) || fkColumns.Contains(name)))
            {
                blocking = true;
                notes.Add($"Foreign key {group.Key} overlaps another generated key or a database-generated column.");
                continue;
            }

            foreach (var name in mapped) fkColumns.Add(name);
            var existing = await ReadParentKeysAsync(connection, provider, keys, ct);
            if (existing.Count == 0)
            {
                if (columns.Any(c => mapped.Contains(c.Schema.Name) && !c.Schema.IsNullable))
                {
                    blocking = true;
                    notes.Add($"Add parent rows for required foreign key {group.Key} first.");
                }
                else
                {
                    columns.RemoveAll(c => mapped.Contains(c.Schema.Name));
                    notes.Add($"Optional foreign key {group.Key} will use NULL.");
                }
                continue;
            }

            foreign.Add((mapped, existing));
            notes.Add($"Foreign key {group.Key} uses existing parent rows.");
        }

        foreach (var column in columns.Where(c => !fkColumns.Contains(c.Schema.Name) && !CanGenerate(c)).ToList())
        {
            if (IsRequired(column.Schema))
            {
                blocking = true;
                notes.Add($"{column.Schema.Name} requires a value of type {column.Schema.DataType}. Use CSV import for this table.");
            }
            else
            {
                notes.Add($"{column.Schema.Name} will use its database default or NULL.");
                columns.Remove(column);
            }
        }
        if (columns.Count == 0)
        {
            blocking = true;
            notes.Add("There are no writable columns available for generation.");
        }

        var rows = new List<(long Line, object[] Values)>();
        var preview = new List<string?[]>();
        var random = new Random(request.Seed);
        if (!blocking)
        {
            for (var index = 0; index < request.Count; index++)
            {
                var keys = new Dictionary<string, object>(StringComparer.Ordinal);
                foreach (var (names, parents) in foreign)
                {
                    var parent = parents[random.Next(parents.Count)];
                    for (var i = 0; i < names.Length; i++) keys[names[i]] = parent[i];
                }
                var first = SampleFirstNames[random.Next(SampleFirstNames.Length)];
                var last = SampleLastNames[random.Next(SampleLastNames.Length)];
                var values = columns.Select(c => keys.TryGetValue(c.Schema.Name, out var key) ? key
                    : GenerateValue(c, random, request.Seed, index, first, last)).ToArray();
                rows.Add((index + 1, values));
                if (preview.Count < 8) preview.Add(values.Select(value => TextForPreview(value)).ToArray());
            }
        }

        var namesForPreview = columns.Select(c => c.Schema.Name).ToArray();
        var fingerprint = JsonSerializer.SerializeToUtf8Bytes(new { request.Database, table.Schema, table.Name, namesForPreview, Data = rows.Select(row => row.Values) });
        var hash = Convert.ToHexString(SHA256.HashData(fingerprint));
        return new(columns.ToArray(), rows, new(namesForPreview, preview, notes, request.Count, hash, !blocking));
    }

    private static async Task<List<object[]>> ReadParentKeysAsync(DbConnection connection, IDatabaseProvider provider,
        SchemaForeignKeyInfo[] keys, CancellationToken ct)
    {
        var columns = keys.Select(k => provider.QuoteIdentifier(k.ReferencedColumn)).ToArray();
        var projection = string.Join(", ", columns);
        var table = provider.FormatQualifiedTable(keys[0].ReferencedSchema, keys[0].ReferencedTable);
        var predicate = string.Join(" AND ", columns.Select(column => $"{column} IS NOT NULL"));
        var sql = $"FROM {table} WHERE {predicate} ORDER BY {projection}";
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 15;
        command.CommandText = provider.Kind switch
        {
            DatabaseKind.SqlServer => $"SELECT TOP (100) {projection} {sql};",
            DatabaseKind.Firebird => $"SELECT FIRST 100 {projection} {sql};",
            _ => $"SELECT {projection} {sql} LIMIT 100;"
        };
        var rows = new List<object[]>();
        await using var reader = await command.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            var row = new object[columns.Length];
            reader.GetValues(row);
            rows.Add(row);
        }
        return rows;
    }

    private static bool CanGenerate(Column c)
        => c.ValueType == typeof(string) || c.ValueType == typeof(Guid) || c.ValueType == typeof(bool) ||
           c.ValueType == typeof(DateOnly) || c.ValueType == typeof(DateTime) || c.ValueType == typeof(DateTimeOffset) ||
           c.ValueType == typeof(TimeOnly) || c.ValueType == typeof(TimeSpan) ||
           Type.GetTypeCode(c.ValueType) is TypeCode.Decimal or TypeCode.Double or TypeCode.Single or TypeCode.Byte or TypeCode.SByte
               or TypeCode.Int16 or TypeCode.UInt16 or TypeCode.Int32 or TypeCode.UInt32 or TypeCode.Int64 or TypeCode.UInt64;

    private static object GenerateValue(Column column, Random random, int seed, int index, string first, string last)
    {
        var type = column.ValueType;
        var name = column.Schema.Name.ToLowerInvariant().Replace("_", "");
        var unique = $"{unchecked((uint)seed):x}-{index + 1}";
        var day = new DateTime(2024, 1, 1).AddDays(random.Next(700));
        if (type == typeof(string))
        {
            var label = name switch
            {
                _ when column.DatabaseType is "json" or "jsonb" => JsonSerializer.Serialize(new { sample = unique }),
                "firstname" or "givenname" => first,
                "lastname" or "surname" or "familyname" => last,
                _ when name.Contains("email") => $"{first}.{last}.{unique}@example.test".ToLowerInvariant(),
                "city" => SampleCities[random.Next(SampleCities.Length)],
                "status" => new[] { "active", "pending", "inactive" }[random.Next(3)],
                _ when name.Contains("date") => day.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),
                _ when name.Contains("phone") => $"555-01{index % 100:00}",
                _ when name.Contains("name") => $"{first} {last}",
                _ => $"Sample {unique}"
            };
            if (column.Schema.IsPrimaryKey) label = unique;
            var size = column.Length.GetValueOrDefault();
            return size > 0 && label.Length > size
                ? (column.Schema.IsPrimaryKey ? label[^size..] : label[..size])
                : label;
        }
        if (type == typeof(Guid))
        {
            var bytes = new byte[16];
            random.NextBytes(bytes);
            return new Guid(bytes);
        }
        if (type == typeof(bool)) return random.Next(2) == 1;
        if (type == typeof(DateOnly)) return DateOnly.FromDateTime(day);
        if (type == typeof(DateTime)) return column.DatabaseType is "timestamp with time zone" or "timestamptz"
            ? DateTime.SpecifyKind(day, DateTimeKind.Utc) : day;
        if (type == typeof(DateTimeOffset)) return new DateTimeOffset(day, TimeSpan.Zero);
        if (type == typeof(TimeOnly)) return new TimeOnly(random.Next(24), random.Next(60));
        if (type == typeof(TimeSpan)) return TimeSpan.FromMinutes(random.Next(24 * 60));
        if (type == typeof(decimal)) return random.Next(100, 10_000) / 100m;
        if (type == typeof(double)) return Math.Round(random.NextDouble() * 100, 2);
        if (type == typeof(float)) return (float)Math.Round(random.NextDouble() * 100, 2);

        var number = column.Schema.IsPrimaryKey
            ? (int)(unchecked((uint)seed) % 20_000) + index + 1 : random.Next(1, 101);
        if (type == typeof(byte)) number %= 256;
        if (type == typeof(sbyte)) number = (number % 256) - 128;
        return Convert.ChangeType(number, type, CultureInfo.InvariantCulture);
    }

    private static string? TextForPreview(object value)
    {
        if (value is DBNull) return null;
        var text = Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
        return text.Length <= 160 ? text : text[..160] + "…";
    }
}
