using System.Collections.Concurrent;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;

namespace DbExplorer.Engine.Services;

public sealed partial class AiAssistantService
{
    private static readonly JsonSerializerOptions CamelJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private sealed record PendingSamplingApproval(
        string ApprovalId,
        string ProjectId,
        string ConnectionId,
        string? Database,
        string Sql,
        string Reason,
        DateTimeOffset CreatedAt
    );

    private readonly AppDatabase _appDb;
    private readonly ProjectService _projects;
    private readonly QueryExecutionService _queryExec;
    private readonly IHttpClientFactory _httpFactory;
    private readonly ConcurrentDictionary<string, PendingSamplingApproval> _pendingApprovals = new();

    public AiAssistantService(
        AppDatabase appDb,
        ProjectService projects,
        QueryExecutionService queryExec,
        IHttpClientFactory httpFactory)
    {
        _appDb = appDb;
        _projects = projects;
        _queryExec = queryExec;
        _httpFactory = httpFactory;
    }

    private HttpClient CreateHttpClient() => _httpFactory.CreateClient("ai");

    public async Task<AiChatResponse> ChatAsync(AiChatRequest req, CancellationToken ct)
    {
        var collected = new StringBuilder();
        var contextUsed = new List<string>();
        var toolTraces = new List<AiToolTrace>();
        AiSamplingApprovalRequest? pendingApproval = null;
        var usedFallback = false;

        await RunChatCoreAsync(
            req,
            onEvent: (eventName, payload) =>
            {
                switch (eventName)
                {
                    case "context":
                        if (payload is List<string> ctx) contextUsed = ctx;
                        break;
                    case "tool":
                        if (payload is AiToolTrace trace) toolTraces.Add(trace);
                        break;
                    case "delta":
                        if (payload is string delta) collected.Append(delta);
                        break;
                    case "approval_required":
                        if (payload is AiSamplingApprovalRequest appr) pendingApproval = appr;
                        break;
                    case "fallback":
                        usedFallback = true;
                        break;
                }
                return Task.CompletedTask;
            },
            ct);

        var reply = collected.ToString();
        return new AiChatResponse(
            reply,
            ExtractSqlBlock(reply),
            contextUsed,
            req.ExposureMode,
            usedFallback,
            toolTraces.Count > 0 ? toolTraces : null,
            pendingApproval
        );
    }

    public async Task StreamChatAsync(AiChatRequest req, HttpResponse response, CancellationToken ct)
    {
        response.StatusCode = StatusCodes.Status200OK;
        response.ContentType = "text/event-stream; charset=utf-8";
        response.Headers.CacheControl = "no-cache";
        response.Headers.Connection = "keep-alive";
        response.Headers["X-Accel-Buffering"] = "no";

        var fullReply = new StringBuilder();
        var contextUsed = new List<string>();
        var toolTraces = new List<AiToolTrace>();
        AiSamplingApprovalRequest? pendingApproval = null;
        var usedFallback = false;

        async Task WriteSseAsync(string eventName, object data)
        {
            var json = JsonSerializer.Serialize(data, CamelJson);
            await response.WriteAsync($"event: {eventName}\ndata: {json}\n\n", ct);
            await response.Body.FlushAsync(ct);
        }

        try
        {
            await RunChatCoreAsync(
                req,
                onEvent: async (eventName, payload) =>
                {
                    switch (eventName)
                    {
                        case "context":
                            if (payload is List<string> ctx)
                            {
                                contextUsed = ctx;
                                await WriteSseAsync("context", new { contextUsed = ctx });
                            }
                            break;
                        case "tool":
                            if (payload is AiToolTrace trace)
                            {
                                toolTraces.Add(trace);
                                await WriteSseAsync("tool", trace);
                            }
                            break;
                        case "delta":
                            if (payload is string delta)
                            {
                                fullReply.Append(delta);
                                await WriteSseAsync("delta", new { text = delta });
                            }
                            break;
                        case "approval_required":
                            if (payload is AiSamplingApprovalRequest appr)
                            {
                                pendingApproval = appr;
                                await WriteSseAsync("approval_required", appr);
                            }
                            break;
                        case "fallback":
                            usedFallback = true;
                            break;
                    }
                },
                ct);

            var finalText = fullReply.ToString();
            await WriteSseAsync("done", new
            {
                reply = finalText,
                suggestedSql = ExtractSqlBlock(finalText),
                contextUsed,
                exposureMode = req.ExposureMode,
                usedLocalFallback = usedFallback,
                toolTraces,
                pendingApproval
            });
        }
        catch (OperationCanceledException)
        {
            // Client disconnected or cancelled
        }
        catch (Exception ex)
        {
            await WriteSseAsync("error", new { message = ex.Message });
        }
    }

    public async Task<AiApprovalResultResponse> ResolveSamplingApprovalAsync(
        string approvalId,
        bool approved,
        CancellationToken ct)
    {
        PruneExpiredApprovals();
        if (!_pendingApprovals.TryRemove(approvalId, out var pending))
        {
            return new AiApprovalResultResponse(approvalId, false, Error: "Approval request expired or already used.");
        }

        if (!approved)
        {
            return new AiApprovalResultResponse(approvalId, false);
        }

        if (!QueryExecutionService.IsSingleReadOnlySelect(pending.Sql))
        {
            return new AiApprovalResultResponse(approvalId, false, Error: "Blocked: only a single read-only SELECT statement is allowed for sampling.");
        }

        try
        {
            var project = _projects.GetProject(pending.ProjectId);
            var connConfig = project.Connections.FirstOrDefault(c => c.Id == pending.ConnectionId)
                ?? throw new KeyNotFoundException($"Connection '{pending.ConnectionId}' not found.");

            var (conn, _, tunnel) = await _queryExec.OpenConnectionAsync(project, connConfig, ct, pending.Database);
            using (tunnel)
            await using (conn)
            {
                // Execute inside a transaction that is ALWAYS rolled back as a defense-in-depth read-only guard
                await using var tx = await conn.BeginTransactionAsync(ct);
                try
                {
                    await using var cmd = conn.CreateCommand();
                    cmd.Transaction = tx;
                    cmd.CommandText = pending.Sql;
                    cmd.CommandTimeout = 15;

                    await using var reader = await cmd.ExecuteReaderAsync(ct);
                    var cols = new List<string>();
                    for (var i = 0; i < reader.FieldCount; i++)
                    {
                        cols.Add(reader.GetName(i));
                    }

                    var rows = new List<object?[]>();
                    const int maxSampleRows = 5;
                    while (rows.Count < maxSampleRows && await reader.ReadAsync(ct))
                    {
                        var row = new object?[reader.FieldCount];
                        for (var i = 0; i < reader.FieldCount; i++)
                        {
                            var val = reader.IsDBNull(i) ? null : reader.GetValue(i);
                            row[i] = val is byte[] b ? $"<{b.Length} bytes>" : val?.ToString();
                        }
                        rows.Add(row);
                    }

                    return new AiApprovalResultResponse(approvalId, true, cols, rows);
                }
                finally
                {
                    try { await tx.RollbackAsync(ct); } catch { }
                }
            }
        }
        catch (Exception ex)
        {
            return new AiApprovalResultResponse(approvalId, false, Error: ex.Message);
        }
    }

    private async Task RunChatCoreAsync(
        AiChatRequest req,
        Func<string, object, Task> onEvent,
        CancellationToken ct)
    {
        var contextUsed = new List<string>();
        var systemPrompt = new StringBuilder();
        systemPrompt.AppendLine("You are an expert SQL assistant embedded inside DB Explorer.");
        systemPrompt.AppendLine("Write concise, dialect-accurate SQL. Wrap runnable SQL in a single ```sql code block.");
        systemPrompt.AppendLine("Use schema tools when you need exact column names, types, or foreign key relationships.");

        DatabaseSchemaResponse? schema = null;
        ConnectionConfig? conn = null;
        string? effectiveDb = null;

        if (!string.IsNullOrWhiteSpace(req.ConnectionId))
        {
            var project = _projects.GetProject(req.ProjectId);
            conn = project.Connections.FirstOrDefault(c => c.Id == req.ConnectionId);
            if (conn is not null)
            {
                effectiveDb = QueryExecutionService.ResolveEffectiveDatabase(conn, req.Database);
                schema = _appDb.GetCachedSchema(req.ConnectionId, effectiveDb);
            }
        }

        if (conn is not null)
        {
            systemPrompt.AppendLine($"Target Dialect: {conn.Kind}");
            contextUsed.Add($"Dialect: {conn.Kind}");
            if (!string.IsNullOrWhiteSpace(effectiveDb))
            {
                systemPrompt.AppendLine($"Target Database: {effectiveDb}");
                contextUsed.Add($"DB: {effectiveDb}");
            }
        }

        if (schema is not null && schema.Objects.Count > 0)
        {
            var lastUserMsg = req.Messages.LastOrDefault(m => m.Role == "user")?.Content ?? string.Empty;
            var relevant = SelectRelevantTables(schema.Objects, lastUserMsg, 20);
            systemPrompt.AppendLine($"\nDatabase Schema ({relevant.Count}/{schema.Objects.Count} tables/views — cached metadata, zero row data):");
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
            contextUsed.Add($"Schema: {relevant.Count}/{schema.Objects.Count} objects");
        }

        if (!string.IsNullOrWhiteSpace(req.ActiveSql))
        {
            systemPrompt.AppendLine("\nActive SQL Editor Content:\n```sql\n" + req.ActiveSql + "\n```");
            contextUsed.Add("Active SQL");
        }

        if (req.ExposureMode >= AiExposureMode.SchemaAndDiagnostics && !string.IsNullOrWhiteSpace(req.LastError))
        {
            systemPrompt.AppendLine($"\nLast Query Error:\n{req.LastError}");
            contextUsed.Add("Last SQL error");
        }

        await onEvent("context", contextUsed);

        // Resolve provider & decrypted API key (request override > encrypted vault > env var)
        var (storedPublic, storedKey) = _appDb.GetAiSettingsWithKey();
        var provider = (req.ProviderSettings?.Provider ?? storedPublic.Provider ?? "openai").Trim().ToLowerInvariant();
        var model = req.ProviderSettings?.Model ?? storedPublic.Model ?? DefaultModelFor(provider);
        var baseUrl = req.ProviderSettings?.BaseUrl ?? storedPublic.BaseUrl ?? DefaultBaseUrlFor(provider);
        var apiKey = req.ProviderSettings?.ApiKey ?? storedKey ?? FallbackEnvApiKey(provider);

        if (string.IsNullOrWhiteSpace(apiKey) && provider != "ollama")
        {
            await onEvent("fallback", true);
            await RunLocalFallbackAsync(req, conn, effectiveDb, schema, contextUsed, onEvent, ct);
            return;
        }

        try
        {
            switch (provider)
            {
                case "anthropic":
                    await RunAnthropicWithToolsAsync(req, conn, effectiveDb, schema, systemPrompt.ToString(), baseUrl, model, apiKey!, onEvent, ct);
                    break;
                case "gemini":
                    await RunGeminiStreamAsync(req, systemPrompt.ToString(), baseUrl, model, apiKey!, onEvent, ct);
                    break;
                default:
                    await RunOpenAiCompatibleWithToolsAsync(req, conn, effectiveDb, schema, systemPrompt.ToString(), baseUrl, model, apiKey, onEvent, ct);
                    break;
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            await onEvent("fallback", true);
            await onEvent("delta", $"Could not reach {provider} endpoint ({ex.Message}). Check your AI Settings (gear icon) or switch to local Ollama.");
        }
    }

    private async Task RunOpenAiCompatibleWithToolsAsync(
        AiChatRequest req,
        ConnectionConfig? conn,
        string? effectiveDb,
        DatabaseSchemaResponse? schema,
        string systemPrompt,
        string baseUrl,
        string model,
        string? apiKey,
        Func<string, object, Task> onEvent,
        CancellationToken ct)
    {
        var messages = new List<object>
        {
            new { role = "system", content = systemPrompt }
        };
        messages.AddRange(req.Messages.Select(m => (object)new { role = m.Role, content = m.Content }));

        var tools = BuildOpenAiToolDefinitions(req.ExposureMode, schema is not null, conn is not null);

        // Up to 4 rounds: tool calls run non-streamed or streamed; final text turn streams token deltas
        for (var round = 0; round < 4; round++)
        {
            var allowToolsThisRound = tools.Count > 0 && round < 3;
            using var httpReq = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl.TrimEnd('/')}/chat/completions");
            if (!string.IsNullOrWhiteSpace(apiKey))
            {
                httpReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
            }

            var bodyObj = allowToolsThisRound
                ? (object)new { model, messages, tools, temperature = 0.2, stream = true }
                : new { model, messages, temperature = 0.2, stream = true };

            httpReq.Content = new StringContent(JsonSerializer.Serialize(bodyObj), Encoding.UTF8, "application/json");

            using var res = await CreateHttpClient().SendAsync(httpReq, HttpCompletionOption.ResponseHeadersRead, ct);
            if (!res.IsSuccessStatusCode)
            {
                var errBody = await res.Content.ReadAsStringAsync(ct);
                await onEvent("delta", $"AI provider returned {(int)res.StatusCode}: {errBody}");
                return;
            }

            var toolCallsByIndex = new Dictionary<int, (string Id, string Name, StringBuilder Args)>();
            var assistantText = new StringBuilder();

            await using var stream = await res.Content.ReadAsStreamAsync(ct);
            using var reader = new StreamReader(stream);
            string? line;
            while ((line = await reader.ReadLineAsync(ct)) is not null)
            {
                if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
                var data = line[5..].Trim();
                if (string.IsNullOrEmpty(data) || data == "[DONE]") break;

                using var doc = JsonDocument.Parse(data);
                if (!doc.RootElement.TryGetProperty("choices", out var choices) || choices.GetArrayLength() == 0)
                {
                    continue;
                }

                var delta = choices[0].GetProperty("delta");
                if (delta.TryGetProperty("content", out var contentProp) && contentProp.ValueKind == JsonValueKind.String)
                {
                    var chunk = contentProp.GetString();
                    if (!string.IsNullOrEmpty(chunk))
                    {
                        assistantText.Append(chunk);
                        await onEvent("delta", chunk);
                    }
                }

                if (delta.TryGetProperty("tool_calls", out var tcArray) && tcArray.ValueKind == JsonValueKind.Array)
                {
                    foreach (var tc in tcArray.EnumerateArray())
                    {
                        var idx = tc.TryGetProperty("index", out var idxProp) ? idxProp.GetInt32() : 0;
                        if (!toolCallsByIndex.TryGetValue(idx, out var entry))
                        {
                            entry = (string.Empty, string.Empty, new StringBuilder());
                        }
                        if (tc.TryGetProperty("id", out var idProp) && idProp.ValueKind == JsonValueKind.String)
                        {
                            entry.Id = idProp.GetString() ?? entry.Id;
                        }
                        if (tc.TryGetProperty("function", out var fn))
                        {
                            if (fn.TryGetProperty("name", out var nProp) && nProp.ValueKind == JsonValueKind.String)
                            {
                                entry.Name += nProp.GetString();
                            }
                            if (fn.TryGetProperty("arguments", out var aProp) && aProp.ValueKind == JsonValueKind.String)
                            {
                                entry.Args.Append(aProp.GetString());
                            }
                        }
                        toolCallsByIndex[idx] = entry;
                    }
                }
            }

            if (toolCallsByIndex.Count == 0)
            {
                return;
            }

            // Record assistant tool_calls turn and execute each local tool safely
            var orderedCalls = toolCallsByIndex.OrderBy(kv => kv.Key).Select(kv => kv.Value).ToList();
            messages.Add(new
            {
                role = "assistant",
                content = assistantText.Length > 0 ? assistantText.ToString() : null,
                tool_calls = orderedCalls.Select(c => new
                {
                    id = c.Id,
                    type = "function",
                    function = new { name = c.Name, arguments = c.Args.ToString() }
                }).ToList()
            });

            var haltedForApproval = false;
            foreach (var call in orderedCalls)
            {
                var (toolOutput, trace, approvalReq) = await ExecuteToolAsync(
                    call.Name, call.Args.ToString(), req, conn, effectiveDb, schema, ct);
                await onEvent("tool", trace);
                if (approvalReq is not null)
                {
                    await onEvent("approval_required", approvalReq);
                    await onEvent("delta", $"\n\nI'd like to run a read-only sample query (capped at 5 rows) to inspect data shape. Please approve or deny the sampling request below.");
                    haltedForApproval = true;
                }
                messages.Add(new { role = "tool", tool_call_id = call.Id, content = toolOutput });
            }

            if (haltedForApproval) return;
        }
    }

    private async Task RunAnthropicWithToolsAsync(
        AiChatRequest req,
        ConnectionConfig? conn,
        string? effectiveDb,
        DatabaseSchemaResponse? schema,
        string systemPrompt,
        string baseUrl,
        string model,
        string apiKey,
        Func<string, object, Task> onEvent,
        CancellationToken ct)
    {
        var messages = req.Messages.Select(m => (object)new { role = m.Role, content = m.Content }).ToList();
        var tools = BuildAnthropicToolDefinitions(req.ExposureMode, schema is not null, conn is not null);

        for (var round = 0; round < 4; round++)
        {
            using var httpReq = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl.TrimEnd('/')}/messages");
            httpReq.Headers.Add("x-api-key", apiKey);
            httpReq.Headers.Add("anthropic-version", "2023-06-01");

            var bodyObj = tools.Count > 0 && round < 3
                ? (object)new { model, max_tokens = 2048, system = systemPrompt, messages, tools, stream = true }
                : new { model, max_tokens = 2048, system = systemPrompt, messages, stream = true };

            httpReq.Content = new StringContent(JsonSerializer.Serialize(bodyObj), Encoding.UTF8, "application/json");
            using var res = await CreateHttpClient().SendAsync(httpReq, HttpCompletionOption.ResponseHeadersRead, ct);
            if (!res.IsSuccessStatusCode)
            {
                var err = await res.Content.ReadAsStringAsync(ct);
                await onEvent("delta", $"Anthropic API returned {(int)res.StatusCode}: {err}");
                return;
            }

            var toolUses = new List<(string Id, string Name, StringBuilder Args)>();
            (string Id, string Name, StringBuilder Args)? activeTool = null;

            await using var stream = await res.Content.ReadAsStreamAsync(ct);
            using var reader = new StreamReader(stream);
            string? line;
            while ((line = await reader.ReadLineAsync(ct)) is not null)
            {
                if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
                var data = line[5..].Trim();
                if (string.IsNullOrEmpty(data)) continue;

                using var doc = JsonDocument.Parse(data);
                var type = doc.RootElement.TryGetProperty("type", out var tProp) ? tProp.GetString() : null;
                if (type == "content_block_start" && doc.RootElement.TryGetProperty("content_block", out var cb))
                {
                    if (cb.TryGetProperty("type", out var cbType) && cbType.GetString() == "tool_use")
                    {
                        activeTool = (cb.GetProperty("id").GetString() ?? "", cb.GetProperty("name").GetString() ?? "", new StringBuilder());
                    }
                }
                else if (type == "content_block_delta" && doc.RootElement.TryGetProperty("delta", out var d))
                {
                    var dType = d.TryGetProperty("type", out var dt) ? dt.GetString() : null;
                    if (dType == "text_delta" && d.TryGetProperty("text", out var txt))
                    {
                        var chunk = txt.GetString();
                        if (!string.IsNullOrEmpty(chunk)) await onEvent("delta", chunk);
                    }
                    else if (dType == "input_json_delta" && activeTool is not null && d.TryGetProperty("partial_json", out var pj))
                    {
                        activeTool.Value.Args.Append(pj.GetString());
                    }
                }
                else if (type == "content_block_stop" && activeTool is not null)
                {
                    toolUses.Add(activeTool.Value);
                    activeTool = null;
                }
            }

            if (toolUses.Count == 0) return;

            messages.Add(new
            {
                role = "assistant",
                content = toolUses.Select(t => new
                {
                    type = "tool_use",
                    id = t.Id,
                    name = t.Name,
                    input = JsonDocument.Parse(string.IsNullOrWhiteSpace(t.Args.ToString()) ? "{}" : t.Args.ToString()).RootElement.Clone()
                }).ToList()
            });

            var toolResults = new List<object>();
            var haltedForApproval = false;
            foreach (var call in toolUses)
            {
                var (toolOutput, trace, approvalReq) = await ExecuteToolAsync(
                    call.Name, call.Args.ToString(), req, conn, effectiveDb, schema, ct);
                await onEvent("tool", trace);
                if (approvalReq is not null)
                {
                    await onEvent("approval_required", approvalReq);
                    await onEvent("delta", "\n\nI'd like to run a read-only sample query (capped at 5 rows). Please approve or deny below.");
                    haltedForApproval = true;
                }
                toolResults.Add(new { type = "tool_result", tool_use_id = call.Id, content = toolOutput });
            }

            if (haltedForApproval) return;
            messages.Add(new { role = "user", content = toolResults });
        }
    }

    private async Task RunGeminiStreamAsync(
        AiChatRequest req,
        string systemPrompt,
        string baseUrl,
        string model,
        string apiKey,
        Func<string, object, Task> onEvent,
        CancellationToken ct)
    {
        var url = $"{baseUrl.TrimEnd('/')}/models/{model}:streamGenerateContent?alt=sse&key={Uri.EscapeDataString(apiKey)}";
        var contents = req.Messages.Select(m => new
        {
            role = m.Role == "assistant" ? "model" : "user",
            parts = new[] { new { text = m.Content } }
        }).ToList();

        using var httpReq = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = new StringContent(JsonSerializer.Serialize(new
            {
                systemInstruction = new { parts = new[] { new { text = systemPrompt } } },
                contents
            }), Encoding.UTF8, "application/json")
        };

        using var res = await CreateHttpClient().SendAsync(httpReq, HttpCompletionOption.ResponseHeadersRead, ct);
        if (!res.IsSuccessStatusCode)
        {
            var err = await res.Content.ReadAsStringAsync(ct);
            await onEvent("delta", $"Gemini API returned {(int)res.StatusCode}: {err}");
            return;
        }

        await using var stream = await res.Content.ReadAsStreamAsync(ct);
        using var reader = new StreamReader(stream);
        string? line;
        while ((line = await reader.ReadLineAsync(ct)) is not null)
        {
            if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
            var data = line[5..].Trim();
            if (string.IsNullOrEmpty(data)) continue;

            using var doc = JsonDocument.Parse(data);
            if (doc.RootElement.TryGetProperty("candidates", out var cands) && cands.GetArrayLength() > 0)
            {
                var content = cands[0].GetProperty("content");
                if (content.TryGetProperty("parts", out var parts))
                {
                    foreach (var p in parts.EnumerateArray())
                    {
                        if (p.TryGetProperty("text", out var txt) && txt.ValueKind == JsonValueKind.String)
                        {
                            var chunk = txt.GetString();
                            if (!string.IsNullOrEmpty(chunk)) await onEvent("delta", chunk);
                        }
                    }
                }
            }
        }
    }

    private async Task<(string Output, AiToolTrace Trace, AiSamplingApprovalRequest? Approval)> ExecuteToolAsync(
        string toolName,
        string argsJson,
        AiChatRequest req,
        ConnectionConfig? conn,
        string? effectiveDb,
        DatabaseSchemaResponse? schema,
        CancellationToken ct)
    {
        using var argsDoc = JsonDocument.Parse(string.IsNullOrWhiteSpace(argsJson) ? "{}" : argsJson);
        var root = argsDoc.RootElement;

        switch (toolName)
        {
            case "list_tables":
            {
                var search = root.TryGetProperty("search", out var sp) ? sp.GetString() ?? "" : "";
                var all = schema?.Objects ?? [];
                var matches = string.IsNullOrWhiteSpace(search)
                    ? all.Take(50).ToList()
                    : all.Where(o => o.Name.Contains(search, StringComparison.OrdinalIgnoreCase) || o.Schema.Contains(search, StringComparison.OrdinalIgnoreCase)).Take(50).ToList();
                var text = string.Join("\n", matches.Select(m => $"{m.Schema}.{m.Name} ({m.ObjectType}, {m.Columns.Count} cols)"));
                return (
                    string.IsNullOrEmpty(text) ? "No matching tables found." : text,
                    new AiToolTrace("list_tables", string.IsNullOrEmpty(search) ? "all" : $"search=\"{search}\"", $"{matches.Count} object(s)"),
                    null
                );
            }

            case "describe_table":
            {
                var tableName = root.TryGetProperty("table", out var tp) ? tp.GetString() ?? "" : "";
                var schemaName = root.TryGetProperty("schema", out var sp) ? sp.GetString() : null;
                var tbl = schema?.Objects.FirstOrDefault(o =>
                    o.Name.Equals(tableName, StringComparison.OrdinalIgnoreCase) &&
                    (string.IsNullOrWhiteSpace(schemaName) || o.Schema.Equals(schemaName, StringComparison.OrdinalIgnoreCase)));
                if (tbl is null)
                {
                    return ($"Table '{tableName}' not found in cached schema.", new AiToolTrace("describe_table", tableName, "not found"), null);
                }
                var sb = new StringBuilder();
                sb.AppendLine($"{tbl.Schema}.{tbl.Name} ({tbl.ObjectType}):");
                foreach (var c in tbl.Columns)
                {
                    sb.AppendLine($"  - {c.Name}: {c.DataType}{(c.IsPrimaryKey ? " PRIMARY KEY" : "")}{(!c.IsNullable ? " NOT NULL" : "")}{(c.DefaultValue is not null ? $" DEFAULT {c.DefaultValue}" : "")}");
                }
                foreach (var fk in tbl.ForeignKeys)
                {
                    sb.AppendLine($"  - FK {fk.ColumnName} -> {fk.ReferencedSchema}.{fk.ReferencedTable}.{fk.ReferencedColumn}");
                }
                return (sb.ToString(), new AiToolTrace("describe_table", $"{tbl.Schema}.{tbl.Name}", $"{tbl.Columns.Count} cols, {tbl.ForeignKeys.Count} FKs"), null);
            }

            case "find_relationships":
            {
                var tableName = root.TryGetProperty("table", out var tp) ? tp.GetString() ?? "" : "";
                var objs = schema?.Objects ?? [];
                var rels = new List<string>();
                foreach (var o in objs)
                {
                    foreach (var fk in o.ForeignKeys)
                    {
                        if (o.Name.Equals(tableName, StringComparison.OrdinalIgnoreCase) ||
                            fk.ReferencedTable.Equals(tableName, StringComparison.OrdinalIgnoreCase))
                        {
                            rels.Add($"{o.Schema}.{o.Name}.{fk.ColumnName} -> {fk.ReferencedSchema}.{fk.ReferencedTable}.{fk.ReferencedColumn}");
                        }
                    }
                }
                return (
                    rels.Count > 0 ? string.Join("\n", rels) : $"No foreign key relationships found for '{tableName}'.",
                    new AiToolTrace("find_relationships", tableName, $"{rels.Count} relationship(s)"),
                    null
                );
            }

            case "explain_query":
            {
                if (req.ExposureMode < AiExposureMode.SchemaAndDiagnostics || conn is null)
                {
                    return ("EXPLAIN is disabled in current exposure mode.", new AiToolTrace("explain_query", "blocked", "disabled"), null);
                }
                var sql = root.TryGetProperty("sql", out var qp) ? qp.GetString() ?? "" : "";
                if (!QueryExecutionService.IsSingleReadOnlySelect(sql))
                {
                    return ("Blocked: only single read-only SELECT statements can be explained.", new AiToolTrace("explain_query", "blocked", "non-SELECT"), null);
                }
                var planSql = conn.Kind switch
                {
                    DatabaseKind.Sqlite => $"EXPLAIN QUERY PLAN {sql}",
                    DatabaseKind.Postgres => $"EXPLAIN {sql}",
                    DatabaseKind.MySql => $"EXPLAIN {sql}",
                    _ => null
                };
                if (planSql is null)
                {
                    return ($"EXPLAIN tool is not supported for {conn.Kind} yet.", new AiToolTrace("explain_query", conn.Kind.ToString(), "unsupported"), null);
                }
                var planRes = await _queryExec.ExecuteAsync(new ExecuteQueryRequest(req.ProjectId, conn.Id, planSql, null, 50, effectiveDb), ct);
                var planText = planRes.Error is not null
                    ? $"EXPLAIN failed: {planRes.Error}"
                    : string.Join("\n", planRes.Rows.Select(r => string.Join(" | ", r.Select(v => v?.ToString() ?? "NULL"))));
                return (planText, new AiToolTrace("explain_query", $"{conn.Kind}", $"{planRes.Rows.Count} plan line(s)"), null);
            }

            case "sample_query":
            {
                if (req.ExposureMode < AiExposureMode.ReadOnlySampling || conn is null)
                {
                    return ("Read-only sampling is disabled in the current exposure tier.", new AiToolTrace("sample_query", "blocked", "tier < ReadOnlySampling"), null);
                }
                var sql = root.TryGetProperty("sql", out var qp) ? qp.GetString() ?? "" : "";
                var reason = root.TryGetProperty("reason", out var rp) ? rp.GetString() ?? "Inspect sample values" : "Inspect sample values";
                if (!QueryExecutionService.IsSingleReadOnlySelect(sql))
                {
                    return ("Blocked: sample_query only allows a single read-only SELECT statement.", new AiToolTrace("sample_query", "blocked", "non-SELECT"), null);
                }
                var approvalId = $"apr_{Guid.NewGuid():N}";
                var pending = new PendingSamplingApproval(approvalId, req.ProjectId, conn.Id, effectiveDb, sql, reason, DateTimeOffset.UtcNow);
                _pendingApprovals[approvalId] = pending;
                var approvalReq = new AiSamplingApprovalRequest(approvalId, sql, reason, conn.Id, effectiveDb);
                return (
                    "Pending explicit user approval before executing sample_query.",
                    new AiToolTrace("sample_query", reason, "awaiting user approval"),
                    approvalReq
                );
            }

            default:
                return ($"Unknown tool '{toolName}'.", new AiToolTrace(toolName, "", "unknown"), null);
        }
    }

    private async Task RunLocalFallbackAsync(
        AiChatRequest req,
        ConnectionConfig? conn,
        string? effectiveDb,
        DatabaseSchemaResponse? schema,
        List<string> contextUsed,
        Func<string, object, Task> onEvent,
        CancellationToken ct)
    {
        var tableList = schema?.Objects ?? [];
        var lastPrompt = req.Messages.LastOrDefault(m => m.Role == "user")?.Content ?? string.Empty;

        // Demonstrate local schema tool execution even in offline preview mode
        if (tableList.Count > 0)
        {
            await onEvent("tool", new AiToolTrace("list_tables", "local schema cache", $"{tableList.Count} object(s)"));
        }

        var firstTable = SelectRelevantTables(tableList, lastPrompt, 1).FirstOrDefault()
                         ?? tableList.FirstOrDefault(o => o.ObjectType == "TABLE");
        var sampleSql = firstTable is not null
            ? $"SELECT {string.Join(", ", firstTable.Columns.Select(c => c.Name))}\nFROM {firstTable.Name}\nLIMIT 50;"
            : "SELECT 1;";

        // In Tier 3 (ReadOnlySampling), if user asks to sample/preview rows, surface a real interactive approval card!
        if (req.ExposureMode == AiExposureMode.ReadOnlySampling &&
            conn is not null &&
            firstTable is not null &&
            Regex.IsMatch(lastPrompt, @"\b(sample|example|preview|values|rows)\b", RegexOptions.IgnoreCase))
        {
            var probeSql = conn.Kind == DatabaseKind.SqlServer
                ? $"SELECT TOP 5 * FROM [{firstTable.Schema}].[{firstTable.Name}];"
                : $"SELECT * FROM \"{firstTable.Name}\" LIMIT 5;";
            var approvalId = $"apr_{Guid.NewGuid():N}";
            _pendingApprovals[approvalId] = new PendingSamplingApproval(
                approvalId, req.ProjectId, conn.Id, effectiveDb, probeSql,
                $"Inspect up to 5 sample rows from {firstTable.Name}", DateTimeOffset.UtcNow);
            await onEvent("approval_required", new AiSamplingApprovalRequest(
                approvalId, probeSql, $"Inspect up to 5 sample rows from {firstTable.Name}", conn.Id, effectiveDb));
        }

        var errorHint = req.ExposureMode >= AiExposureMode.SchemaAndDiagnostics && !string.IsNullOrWhiteSpace(req.LastError)
            ? $"\n- **Captured SQL Error:** `{req.LastError}`"
            : string.Empty;

        var tableSummary = tableList.Count > 0
            ? string.Join(", ", tableList.Take(8).Select(o => o.Name))
            : "(run a query or refresh schema first)";

        var reply = $"""
            **Offline Schema-Aware Preview** *(Configure OpenAI, Anthropic, Gemini, or local Ollama via the AI Settings gear icon)*

            - **Exposure Tier:** `{req.ExposureMode}`
            - **Loaded Context:** {(contextUsed.Count > 0 ? string.Join(" · ", contextUsed) : "None")}{errorHint}
            - **Known Tables:** {tableSummary}

            ```sql
            {sampleSql}
            ```
            """;

        // Stream in small chunks so the UI exercises the exact same SSE pipeline
        const int chunkSize = 48;
        for (var i = 0; i < reply.Length; i += chunkSize)
        {
            ct.ThrowIfCancellationRequested();
            var len = Math.Min(chunkSize, reply.Length - i);
            await onEvent("delta", reply.Substring(i, len));
        }
    }

    private static List<object> BuildOpenAiToolDefinitions(AiExposureMode mode, bool hasSchema, bool hasConn)
    {
        var list = new List<object>();
        if (hasSchema)
        {
            list.Add(new
            {
                type = "function",
                function = new
                {
                    name = "list_tables",
                    description = "Search tables and views in the cached database schema (zero row data).",
                    parameters = new { type = "object", properties = new { search = new { type = "string" } } }
                }
            });
            list.Add(new
            {
                type = "function",
                function = new
                {
                    name = "describe_table",
                    description = "Get columns, data types, PKs, nullability, and FKs for a table.",
                    parameters = new
                    {
                        type = "object",
                        properties = new { table = new { type = "string" }, schema = new { type = "string" } },
                        required = new[] { "table" }
                    }
                }
            });
            list.Add(new
            {
                type = "function",
                function = new
                {
                    name = "find_relationships",
                    description = "Find inbound and outbound foreign key relationships for a table.",
                    parameters = new
                    {
                        type = "object",
                        properties = new { table = new { type = "string" } },
                        required = new[] { "table" }
                    }
                }
            });
        }

        if (hasConn && mode >= AiExposureMode.SchemaAndDiagnostics)
        {
            list.Add(new
            {
                type = "function",
                function = new
                {
                    name = "explain_query",
                    description = "Run read-only EXPLAIN on a single SELECT statement.",
                    parameters = new
                    {
                        type = "object",
                        properties = new { sql = new { type = "string" } },
                        required = new[] { "sql" }
                    }
                }
            });
        }

        if (hasConn && mode == AiExposureMode.ReadOnlySampling)
        {
            list.Add(new
            {
                type = "function",
                function = new
                {
                    name = "sample_query",
                    description = "Request user approval to run a capped 5-row read-only SELECT sample query.",
                    parameters = new
                    {
                        type = "object",
                        properties = new { sql = new { type = "string" }, reason = new { type = "string" } },
                        required = new[] { "sql", "reason" }
                    }
                }
            });
        }

        return list;
    }

    private static List<object> BuildAnthropicToolDefinitions(AiExposureMode mode, bool hasSchema, bool hasConn)
    {
        var list = new List<object>();
        if (hasSchema)
        {
            list.Add(new
            {
                name = "list_tables",
                description = "Search tables and views in the cached database schema (zero row data).",
                input_schema = new { type = "object", properties = new { search = new { type = "string" } } }
            });
            list.Add(new
            {
                name = "describe_table",
                description = "Get columns, data types, PKs, nullability, and FKs for a table.",
                input_schema = new
                {
                    type = "object",
                    properties = new { table = new { type = "string" }, schema = new { type = "string" } },
                    required = new[] { "table" }
                }
            });
            list.Add(new
            {
                name = "find_relationships",
                description = "Find inbound and outbound foreign key relationships for a table.",
                input_schema = new
                {
                    type = "object",
                    properties = new { table = new { type = "string" } },
                    required = new[] { "table" }
                }
            });
        }

        if (hasConn && mode >= AiExposureMode.SchemaAndDiagnostics)
        {
            list.Add(new
            {
                name = "explain_query",
                description = "Run read-only EXPLAIN on a single SELECT statement.",
                input_schema = new
                {
                    type = "object",
                    properties = new { sql = new { type = "string" } },
                    required = new[] { "sql" }
                }
            });
        }

        if (hasConn && mode == AiExposureMode.ReadOnlySampling)
        {
            list.Add(new
            {
                name = "sample_query",
                description = "Request user approval to run a capped 5-row read-only SELECT sample query.",
                input_schema = new
                {
                    type = "object",
                    properties = new { sql = new { type = "string" }, reason = new { type = "string" } },
                    required = new[] { "sql", "reason" }
                }
            });
        }

        return list;
    }

    private void PruneExpiredApprovals()
    {
        var cutoff = DateTimeOffset.UtcNow.AddMinutes(-10);
        foreach (var (id, item) in _pendingApprovals)
        {
            if (item.CreatedAt < cutoff) _pendingApprovals.TryRemove(id, out _);
        }
    }

    private static string DefaultBaseUrlFor(string provider) => provider switch
    {
        "anthropic" => "https://api.anthropic.com/v1",
        "gemini" => "https://generativelanguage.googleapis.com/v1beta",
        "ollama" => "http://localhost:11434/v1",
        _ => "https://api.openai.com/v1"
    };

    private static string DefaultModelFor(string provider) => provider switch
    {
        "anthropic" => "claude-sonnet-4-20250514",
        "gemini" => "gemini-2.5-flash",
        "ollama" => "llama3.1",
        _ => "gpt-4o-mini"
    };

    private static string? FallbackEnvApiKey(string provider) => provider switch
    {
        "anthropic" => Environment.GetEnvironmentVariable("ANTHROPIC_API_KEY"),
        "gemini" => Environment.GetEnvironmentVariable("GEMINI_API_KEY"),
        "ollama" => null,
        _ => Environment.GetEnvironmentVariable("OPENAI_API_KEY")
    };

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
