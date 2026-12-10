
using System.Data;
using System.Data.Common;
using System.Globalization;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using Microsoft.VisualBasic.FileIO;
using Npgsql;

namespace DbExplorer.Engine.Services;

public sealed record CsvImportRequest(string? Database, string Schema, string Table, string Content,
    bool HasHeaders = true, bool EmptyAsNull = false, List<CsvColumnMapping>? Mapping = null);
public sealed record CsvColumnMapping(int SourceIndex, string TargetColumn);
public sealed record CsvImportColumn(string Name, string DataType, bool Required);
public sealed record CsvImportRow(long Line, string[] Values);
public sealed record CsvImportIssue(long? Line, string? Column, string Message);
public sealed record CsvImportPreview(string[] Headers, List<CsvImportColumn> Columns, List<CsvColumnMapping> Mapping,
    List<CsvImportRow> Sample, int RowCount, int InvalidRows, List<CsvImportIssue> Issues, bool CanImport);

public sealed partial class CsvImportService(ProjectService projects, QueryExecutionService queries)
{
    private const int MaxRows = 10_000;
    private const int MaxTextLength = 5 * 1024 * 1024;
    private sealed record Column(SchemaColumnInfo Schema, string? DatabaseType, int? Length, Type ValueType);
    private sealed record ImportPlan(CsvImportPreview Preview, Column[] Targets, List<(long Line, object[] Values)> Data);

    public async Task<CsvImportPreview> PreviewAsync(string projectId, string connectionId, CsvImportRequest request, CancellationToken ct)
    {
        var (project, config) = Resolve(projectId, connectionId);
        var (connection, provider, tunnel) = await queries.OpenConnectionAsync(project, config, ct, request.Database);
        using (tunnel)
        await using (connection)
        {
            var plan = await BuildPlanAsync(connection, provider, config, request, ct);
            return plan.Preview;
        }
    }

    public async Task<int> ImportAsync(string projectId, string connectionId, CsvImportRequest request, CancellationToken ct)
    {
        var (project, config) = Resolve(projectId, connectionId);
        ConnectionSafeguards.RequireWritable(config);
        if (request.Mapping is null) throw new ArgumentException("Review the column mapping before importing.");
        var (connection, provider, tunnel) = await queries.OpenConnectionAsync(project, config, ct, request.Database);
        using (tunnel)
        await using (connection)
        {
            var plan = await BuildPlanAsync(connection, provider, config, request, ct);
            if (!plan.Preview.CanImport)
                throw new ArgumentException(plan.Preview.Issues.FirstOrDefault()?.Message ?? "Fix the CSV validation errors before importing.");

            await InsertRowsAsync(connection, provider, request.Schema, request.Table, plan.Targets, plan.Data, "CSV line", ct);
            return plan.Data.Count;
        }
    }

    private static async Task InsertRowsAsync(DbConnection connection, IDatabaseProvider provider, string schema, string table,
        Column[] targets, List<(long Line, object[] Values)> data, string recordLabel, CancellationToken ct)
    {
        if (provider.Kind == DatabaseKind.Sqlite)
        {
            await using var enableKeys = connection.CreateCommand();
            enableKeys.CommandText = "PRAGMA foreign_keys = ON;";
            await enableKeys.ExecuteNonQueryAsync(ct);
        }
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var command = connection.CreateCommand();
        command.Transaction = transaction;
        var columns = string.Join(", ", targets.Select(c => provider.QuoteIdentifier(c.Schema.Name)));
        var parameters = targets.Select((_, i) => provider.ParameterName(i)).ToArray();
        command.CommandText = $"INSERT INTO {provider.FormatQualifiedTable(schema, table)} ({columns}) VALUES ({string.Join(", ", parameters)});";
        for (var i = 0; i < parameters.Length; i++)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = parameters[i];
            if (targets[i].ValueType == typeof(byte[]))
                parameter.DbType = DbType.Binary;
            if (parameter is NpgsqlParameter postgres && targets[i].DatabaseType is "json" or "jsonb")
                postgres.DataTypeName = targets[i].DatabaseType;
            command.Parameters.Add(parameter);
        }

        foreach (var (line, values) in data)
        {
            for (var i = 0; i < values.Length; i++)
                command.Parameters[i].Value = values[i];
            try { await command.ExecuteNonQueryAsync(ct); }
            catch (DbException ex)
            {
                EngineDiagnostics.Failure("Insert rows", ex, provider.Kind);
                await transaction.RollbackAsync(CancellationToken.None);
                throw new InvalidOperationException($"{recordLabel} {line} failed. The import was rolled back. {ex.Message}");
            }
        }
        await transaction.CommitAsync(ct);
    }

    private async Task<ImportPlan> BuildPlanAsync(DbConnection connection, IDatabaseProvider provider, ConnectionConfig config,
        CsvImportRequest request, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(request.Content) || request.Content.Length > MaxTextLength)
            throw new ArgumentException("Choose a UTF-8 CSV file up to 5 MB.");
        var schema = await provider.IntrospectSchemaAsync(connection, config, ct);
        var table = schema.Objects.SingleOrDefault(t => t.Schema == request.Schema && t.Name == request.Table && t.ObjectType == "TABLE")
            ?? throw new ArgumentException("Choose an existing table as the import destination.");

        if (provider.Kind is DatabaseKind.MySql or DatabaseKind.Postgres)
            await RequireTransactionalTableAsync(connection, provider.Kind, request, ct);

        var columns = await GetColumnsAsync(connection, provider, table, ct);
        using var csv = new TextFieldParser(new StringReader(request.Content.TrimStart('\uFEFF')))
        {
            TextFieldType = FieldType.Delimited, HasFieldsEnclosedInQuotes = true, TrimWhiteSpace = false
        };
        csv.SetDelimiters(",");
        var firstLine = csv.LineNumber;
        string[] first;
        try { first = csv.ReadFields() ?? throw new ArgumentException("The CSV file is empty."); }
        catch (MalformedLineException) { throw new ArgumentException($"The first CSV record on line {firstLine} is malformed."); }
        var headers = request.HasHeaders ? first : first.Select((_, i) => $"Column {i + 1}").ToArray();
        if (headers.Length > 256) throw new ArgumentException("The CSV file can contain at most 256 columns.");

        var mapping = request.Mapping ?? columns.Select(column =>
            {
                var matches = Enumerable.Range(0, headers.Length)
                    .Where(i => headers[i].Trim().Equals(column.Schema.Name, StringComparison.OrdinalIgnoreCase)).ToArray();
                return (column, matches);
            }).Where(pair => pair.matches.Length == 1)
            .GroupBy(pair => pair.matches[0]).Where(group => group.Count() == 1)
            .Select(group => new CsvColumnMapping(group.Key, group.Single().column.Schema.Name)).ToList();

        var issues = new List<CsvImportIssue>();
        var selected = new List<(CsvColumnMapping Mapping, Column Column)>();
        var usedSources = new HashSet<int>();
        var usedColumns = new HashSet<string>(StringComparer.Ordinal);
        foreach (var map in mapping)
        {
            var target = columns.FirstOrDefault(c => c.Schema.Name == map.TargetColumn);
            if (map.SourceIndex < 0 || map.SourceIndex >= headers.Length || target is null ||
                !usedSources.Add(map.SourceIndex) || !usedColumns.Add(map.TargetColumn))
                issues.Add(new(null, map.TargetColumn, "Map each CSV field and writable destination column at most once."));
            else selected.Add((map, target));
        }
        if (selected.Count == 0) issues.Add(new(null, null, "Map at least one CSV field."));
        foreach (var required in columns.Where(c => IsRequired(c.Schema) && !usedColumns.Contains(c.Schema.Name)))
            issues.Add(new(null, required.Schema.Name, $"Map required column {required.Schema.Name}."));

        var validMapping = issues.Count == 0;
        var sample = new List<CsvImportRow>();
        var data = new List<(long, object[])>();
        var invalid = 0;
        var count = 0;

        void Validate(long line, string[] fields)
        {
            count++;
            if (sample.Count < 8) sample.Add(new(line, fields.Select(value =>
                value.Length > 160 ? value[..160] + "…" : value).ToArray()));
            if (fields.Length != headers.Length)
            {
                invalid++;
                if (issues.Count < 50) issues.Add(new(line, null, $"Expected {headers.Length} fields; found {fields.Length}."));
                return;
            }
            if (!validMapping) return;
            var values = new object[selected.Count];
            var valid = true;
            for (var i = 0; i < selected.Count; i++)
            {
                var (map, column) = selected[i];
                try { values[i] = ConvertValue(fields[map.SourceIndex], column, request.EmptyAsNull); }
                catch (FormatException ex)
                {
                    valid = false;
                    if (issues.Count < 50) issues.Add(new(line, column.Schema.Name, ex.Message));
                }
                catch (OverflowException)
                {
                    valid = false;
                    if (issues.Count < 50) issues.Add(new(line, column.Schema.Name, "Value is outside the column's numeric range."));
                }
            }
            if (valid) data.Add((line, values));
            else invalid++;
        }

        if (!request.HasHeaders) Validate(firstLine, first);
        while (!csv.EndOfData)
        {
            ct.ThrowIfCancellationRequested();
            if (count >= MaxRows) throw new ArgumentException($"The CSV file can contain at most {MaxRows:N0} data records.");
            var line = csv.LineNumber;
            try
            {
                var fields = csv.ReadFields();
                if (fields is not null) Validate(line, fields);
            }
            catch (MalformedLineException)
            {
                count++;
                invalid++;
                if (issues.Count < 50) issues.Add(new(line, null, "Malformed CSV record. Check its quotes and delimiters."));
            }
        }
        if (count == 0) issues.Add(new(null, null, "The CSV has no data rows."));

        var preview = new CsvImportPreview(headers, columns.Select(c =>
            new CsvImportColumn(c.Schema.Name, c.Schema.DataType, IsRequired(c.Schema))).ToList(),
            mapping, sample, count, invalid, issues, !config.ReadOnly && issues.Count == 0 && invalid == 0);
        return new(preview, selected.Select(c => c.Column).ToArray(), data);
    }

    private static async Task<List<Column>> GetColumnsAsync(DbConnection connection, IDatabaseProvider provider, SchemaTableInfo table, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = $"SELECT * FROM {provider.FormatQualifiedTable(table.Schema, table.Name)} WHERE 1 = 0;";
        await using var reader = await command.ExecuteReaderAsync(ct);
        var info = reader.CanGetColumnSchema() ? reader.GetColumnSchema() : null;
        var ordinal = Enumerable.Range(0, reader.FieldCount).ToDictionary(reader.GetName, StringComparer.Ordinal);
        var columns = new List<Column>();
        var sqlite = provider.Kind == DatabaseKind.Sqlite;
        var sqliteIdentity = sqlite && table.HasRowId == true && table.Columns.Count(c => c.IsPrimaryKey) == 1;
        foreach (var schema in table.Columns)
        {
            if (!ordinal.TryGetValue(schema.Name, out var index)) continue;
            var db = info?.FirstOrDefault(c => c.ColumnOrdinal == index);
            if (db?.IsReadOnly == true || (!sqlite && (schema.IsAutoIncrement || db?.IsAutoIncrement == true))) continue;
            var type = sqlite ? SqliteValueType(schema.DataType) : db?.DataType ?? reader.GetFieldType(index);
            var importSchema = sqlite && !sqliteIdentity ? schema with { IsAutoIncrement = false } : schema;
            var isUnboundedText = db?.IsLong == true ||
                (provider.Kind == DatabaseKind.Firebird && schema.DataType.Contains("BLOB", StringComparison.OrdinalIgnoreCase));
            columns.Add(new(importSchema, db?.DataTypeName ?? reader.GetDataTypeName(index), isUnboundedText ? null : db?.ColumnSize, type));
        }
        return columns;
    }

    private static async Task RequireTransactionalTableAsync(DbConnection connection, DatabaseKind kind, CsvImportRequest request, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = kind == DatabaseKind.MySql
            ? """
                SELECT COUNT(*) FROM information_schema.tables t
                JOIN information_schema.engines e ON e.engine = t.engine AND e.transactions = 'YES'
                WHERE t.table_schema = @schema AND t.table_name = @table AND t.table_type = 'BASE TABLE';
                """
            : """
                SELECT COUNT(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = @schema AND c.relname = @table AND c.relkind IN ('r', 'p');
                """;
        foreach (var (name, value) in new[] { ("@schema", request.Schema), ("@table", request.Table) })
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = name;
            parameter.Value = value;
            command.Parameters.Add(parameter);
        }
        if (Convert.ToInt64(await command.ExecuteScalarAsync(ct)) != 1)
            throw new ArgumentException("CSV import requires a local table that supports transactional writes.");
    }

    private static bool IsRequired(SchemaColumnInfo column) => !column.IsNullable && !column.IsAutoIncrement && column.DefaultValue is null;

    private static Type SqliteValueType(string type)
    {
        type = type.ToUpperInvariant();
        if (type.Contains("INT")) return typeof(long);
        if (type.Contains("CHAR") || type.Contains("CLOB") || type.Contains("TEXT") || type.Length == 0) return typeof(string);
        if (type.Contains("BLOB")) return typeof(byte[]);
        if (type.Contains("REAL") || type.Contains("FLOA") || type.Contains("DOUB")) return typeof(double);
        if (type.Contains("DEC") || type.Contains("NUM")) return typeof(decimal);
        return typeof(string);
    }

    private static object ConvertValue(string field, Column column, bool emptyAsNull)
    {
        if (emptyAsNull && field.Length == 0)
        {
            if (!column.Schema.IsNullable) throw new FormatException("This column does not accept NULL.");
            return DBNull.Value;
        }

        var type = column.ValueType;
        var culture = CultureInfo.InvariantCulture;
        if (type == typeof(string))
        {
            if (column.Length is > 0 && field.Length > column.Length) throw new FormatException("Text exceeds the column length.");
            if (column.DatabaseType is "json" or "jsonb")
            {
                try { using var json = System.Text.Json.JsonDocument.Parse(field); }
                catch (System.Text.Json.JsonException) { throw new FormatException("Expected valid JSON."); }
            }
            return field;
        }
        if (type == typeof(byte[]))
        {
            if (!field.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) throw new FormatException("Expected hexadecimal bytes with a 0x prefix.");
            return Convert.FromHexString(field[2..]);
        }
        if (type == typeof(Guid)) return Guid.Parse(field);
        if (type == typeof(DateOnly)) return DateOnly.ParseExact(field, "yyyy-MM-dd", culture);
        if (type == typeof(TimeOnly)) return TimeOnly.Parse(field, culture);
        if (type == typeof(TimeSpan)) return TimeSpan.Parse(field, culture);
        if (type == typeof(DateTimeOffset)) return DateTimeOffset.Parse(field, culture, DateTimeStyles.AssumeUniversal);
        if (type == typeof(DateTime))
        {
            var style = column.DatabaseType is "timestamp with time zone" or "timestamptz"
                ? DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal : DateTimeStyles.None;
            return DateTime.Parse(field, culture, style);
        }
        if (type == typeof(bool)) return field.Trim() switch { "1" => true, "0" => false, _ => bool.Parse(field) };
        if (type == typeof(decimal)) return decimal.Parse(field, NumberStyles.Float, culture);
        if (type == typeof(float))
        {
            var value = float.Parse(field, NumberStyles.Float, culture);
            return float.IsFinite(value) ? value : throw new FormatException("Expected a finite number.");
        }
        if (type == typeof(double))
        {
            var value = double.Parse(field, NumberStyles.Float, culture);
            return double.IsFinite(value) ? value : throw new FormatException("Expected a finite number.");
        }
        if (type.IsPrimitive) return Convert.ChangeType(field, type, culture);
        throw new FormatException($"CSV import does not support values for {column.Schema.DataType}.");
    }

    private (ProjectManifest Project, ConnectionConfig Config) Resolve(string projectId, string connectionId)
    {
        var project = projects.GetProject(projectId);
        var config = project.Connections.FirstOrDefault(c => c.Id == connectionId)
            ?? throw new KeyNotFoundException("The destination connection no longer exists.");
        return (project, config);
    }
}
