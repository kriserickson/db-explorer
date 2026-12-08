using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;

namespace DbExplorer.Engine.Services;

public sealed partial class AiAssistantService
{
    private readonly AppDatabase _appDb;
    private readonly ProjectService _projects;
    private readonly HttpClient _http;

    public AiAssistantService(AppDatabase appDb, ProjectService projects, HttpClient http)
    {
        _appDb = appDb;
        _projects = projects;
        _http = http;
    }

    public async Task<AiChatResponse> ChatAsync(AiChatRequest req, CancellationToken ct)
    {
        var contextUsed = new List<string>();
        var systemPrompt = new StringBuilder();
        systemPrompt.AppendLine("You are an expert SQL assistant embedded inside DB Explorer.");
        systemPrompt.AppendLine("Write concise, dialect-accurate SQL. Wrap runnable SQL in a single ```sql code block.");

        DatabaseSchemaResponse? schema = null;
        ConnectionConfig? conn = null;
        if (!string.IsNullOrWhiteSpace(req.ConnectionId))
        {
            var project = _projects.GetProject(req.ProjectId);
            conn = project.Connections.FirstOrDefault(c => c.Id == req.ConnectionId);
            var effectiveDb = conn is null ? null : QueryExecutionService.ResolveEffectiveDatabase(conn, null);
            schema = _appDb.GetCachedSchema(req.ConnectionId, effectiveDb);
        }

        if (conn is not null)
        {
            systemPrompt.AppendLine($"Target Dialect: {conn.Kind}");
            contextUsed.Add($"Dialect: {conn.Kind}");
        }

        if (schema is not null && schema.Objects.Count > 0)
        {
            // Filter to most relevant tables if schema is huge, otherwise include concise DDL summary
            var lastUserMsg = req.Messages.LastOrDefault(m => m.Role == "user")?.Content ?? string.Empty;
            var relevant = SelectRelevantTables(schema.Objects, lastUserMsg, 25);
            systemPrompt.AppendLine("\nDatabase Schema (cached metadata — zero row data):");
            foreach (var tbl in relevant)
            {
                var cols = string.Join(", ", tbl.Columns.Select(c =>
                    $"{c.Name} {c.DataType}{(c.IsPrimaryKey ? " PK" : "")}{(!c.IsNullable ? " NOT NULL" : "")}"));
                systemPrompt.AppendLine($"- {tbl.Schema}.{tbl.Name} ({tbl.ObjectType}): {cols}");
                foreach (var fk in tbl.ForeignKeys)
                {
                    systemPrompt.AppendLine($"    FK {fk.ColumnName} -> {fk.ReferencedSchema}.{fk.ReferencedTable}.{fk.ReferencedColumn}");
                }
            }
            contextUsed.Add($"Schema: {relevant.Count}/{schema.Objects.Count} tables/views");
        }

        if (!string.IsNullOrWhiteSpace(req.ActiveSql))
        {
            systemPrompt.AppendLine("\nActive SQL Editor Content:\n```sql\n" + req.ActiveSql + "\n```");
            contextUsed.Add("Active SQL buffer");
        }

        if (req.ExposureMode >= AiExposureMode.SchemaAndDiagnostics && !string.IsNullOrWhiteSpace(req.LastError))
        {
            systemPrompt.AppendLine($"\nLast Query Error:\n{req.LastError}");
            contextUsed.Add("Last SQL error");
        }

        // Resolve provider configuration (request settings or environment variables)
        var provider = req.ProviderSettings?.Provider ?? "openai";
        var apiKey = req.ProviderSettings?.ApiKey ?? Environment.GetEnvironmentVariable("OPENAI_API_KEY");
        var baseUrl = req.ProviderSettings?.BaseUrl
            ?? (provider == "ollama" ? "http://localhost:11434/v1" : "https://api.openai.com/v1");
        var model = req.ProviderSettings?.Model
            ?? (provider == "ollama" ? "llama3.1" : "gpt-4o-mini");

        if (string.IsNullOrWhiteSpace(apiKey) && provider != "ollama")
        {
            return BuildLocalFallback(req, schema, contextUsed);
        }

        try
        {
            var payloadMessages = new List<object>
            {
                new { role = "system", content = systemPrompt.ToString() }
            };
            payloadMessages.AddRange(req.Messages.Select(m => (object)new { role = m.Role, content = m.Content }));

            using var httpReq = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl.TrimEnd('/')}/chat/completions");
            if (!string.IsNullOrWhiteSpace(apiKey))
            {
                httpReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
            }
            httpReq.Content = new StringContent(JsonSerializer.Serialize(new
            {
                model,
                messages = payloadMessages,
                temperature = 0.2
            }), Encoding.UTF8, "application/json");

            using var res = await _http.SendAsync(httpReq, ct);
            var body = await res.Content.ReadAsStringAsync(ct);
            if (!res.IsSuccessStatusCode)
            {
                return new AiChatResponse(
                    $"AI provider returned {(int)res.StatusCode}: {body}",
                    null,
                    contextUsed,
                    req.ExposureMode,
                    UsedLocalFallback: true
                );
            }

            using var doc = JsonDocument.Parse(body);
            var reply = doc.RootElement
                .GetProperty("choices")[0]
                .GetProperty("message")
                .GetProperty("content")
                .GetString() ?? string.Empty;

            return new AiChatResponse(reply, ExtractSqlBlock(reply), contextUsed, req.ExposureMode, UsedLocalFallback: false);
        }
        catch (Exception ex)
        {
            return new AiChatResponse(
                $"Could not reach AI endpoint ({ex.Message}). Configure an API key or local Ollama endpoint in the AI drawer.",
                null,
                contextUsed,
                req.ExposureMode,
                UsedLocalFallback: true
            );
        }
    }

    private static AiChatResponse BuildLocalFallback(AiChatRequest req, DatabaseSchemaResponse? schema, List<string> contextUsed)
    {
        var tableSummary = schema is { Objects.Count: > 0 }
            ? string.Join(", ", schema.Objects.Take(8).Select(o => o.Name))
            : "(run a query or refresh schema first)";

        var firstTable = schema?.Objects.FirstOrDefault(o => o.ObjectType == "TABLE");
        var sampleSql = firstTable is not null
            ? $"SELECT {string.Join(", ", firstTable.Columns.Select(c => c.Name))}\nFROM {firstTable.Name}\nLIMIT 50;"
            : "SELECT 1;";

        var reply = $"""
            **Offline Schema-Aware Preview** *(No API key configured yet — set an OpenAI-compatible key or switch provider to local Ollama)*

            - **Exposure Mode:** `{req.ExposureMode}` (strictly enforced by the C# engine)
            - **Loaded Context:** {(contextUsed.Count > 0 ? string.Join(" · ", contextUsed) : "None")}
            - **Known Tables:** {tableSummary}

            Here is a starter query based on your introspected schema:

            ```sql
            {sampleSql}
            ```
            """;

        return new AiChatResponse(reply, sampleSql, contextUsed, req.ExposureMode, UsedLocalFallback: true);
    }

    private static List<SchemaTableInfo> SelectRelevantTables(List<SchemaTableInfo> all, string prompt, int max)
    {
        if (all.Count <= max) return all;
        var tokens = WordRegex().Matches(prompt.ToLowerInvariant()).Select(m => m.Value).ToHashSet();
        return all
            .OrderByDescending(t =>
                (tokens.Contains(t.Name.ToLowerInvariant()) ? 10 : 0) +
                t.Columns.Count(c => tokens.Contains(c.Name.ToLowerInvariant())))
            .Take(max)
            .ToList();
    }

    private static string? ExtractSqlBlock(string markdown)
    {
        var match = SqlFenceRegex().Match(markdown);
        return match.Success ? match.Groups[1].Value.Trim() : null;
    }

    [GeneratedRegex(@"```sql\s*([\s\S]*?)```", RegexOptions.IgnoreCase)]
    private static partial Regex SqlFenceRegex();

    [GeneratedRegex(@"[a-z0-9_]{3,}")]
    private static partial Regex WordRegex();
}
