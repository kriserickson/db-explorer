using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net.Http.Headers;
using System.Security.Cryptography;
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
        string TargetFingerprint,
        string TargetSummary,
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
        var pendingApprovals = new List<AiSamplingApprovalRequest>();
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
                        if (payload is AiSamplingApprovalRequest appr) pendingApprovals.Add(appr);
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
            pendingApprovals.FirstOrDefault(),
            pendingApprovals.Count > 0 ? pendingApprovals : null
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
        var pendingApprovals = new List<AiSamplingApprovalRequest>();
        var usedFallback = false;

        async Task WriteSseAsync(string eventName, object data, CancellationToken writeCt)
        {
            var json = JsonSerializer.Serialize(data, CamelJson);
            await response.WriteAsync($"event: {eventName}\ndata: {json}\n\n", writeCt);
            await response.Body.FlushAsync(writeCt);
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
                                await WriteSseAsync("context", new { contextUsed = ctx }, ct);
                            }
                            break;
                        case "tool":
                            if (payload is AiToolTrace trace)
                            {
                                toolTraces.Add(trace);
                                await WriteSseAsync("tool", trace, ct);
                            }
                            break;
                        case "delta":
                            if (payload is string delta)
                            {
                                fullReply.Append(delta);
                                await WriteSseAsync("delta", new { text = delta }, ct);
                            }
                            break;
                        case "approval_required":
                            if (payload is AiSamplingApprovalRequest appr)
                            {
                                pendingApprovals.Add(appr);
                                await WriteSseAsync("approval_required", appr, ct);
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
                pendingApproval = pendingApprovals.FirstOrDefault(),
                pendingApprovals
            }, ct);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Browser disconnected or user clicked Stop
        }
        catch (OperationCanceledException)
        {
            // Provider HttpClient timeout while browser is still connected — emit a terminal SSE error!
            await WriteSseAsync("error", new { message = "AI provider request timed out." }, CancellationToken.None);
        }
        catch (Exception ex)
        {
            if (!ct.IsCancellationRequested)
            {
                await WriteSseAsync("error", new { message = ex.Message }, CancellationToken.None);
            }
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
            var connConfig = project.Connections.FirstOrDefault(c => c.Id == pending.ConnectionId);
            if (connConfig is null)
            {
                return new AiApprovalResultResponse(approvalId, false, Error: "Approval invalidated: connection no longer exists.");
            }

            // Verify connection target has not been repointed since approval was issued
            var currentEffectiveDb = QueryExecutionService.ResolveEffectiveDatabase(connConfig, pending.Database);
            var currentFingerprint = ComputeTargetFingerprint(connConfig, currentEffectiveDb);
            if (!string.Equals(currentFingerprint, pending.TargetFingerprint, StringComparison.Ordinal))
            {
                return new AiApprovalResultResponse(
                    approvalId,
                    false,
                    Error: "Approval invalidated: connection target changed since this sampling request was issued.");
            }

            if (!_queryExec.SupportsDatabaseEnforcedReadOnly(connConfig.Kind))
            {
                return new AiApprovalResultResponse(
                    approvalId,
                    false,
                    Error: $"Database-enforced read-only sampling is disabled for {connConfig.Kind} connections.");
            }

            // Open a database-enforced read-only connection & read-only transaction (always rolled back)
            var (conn, provider, tunnel) = await _queryExec.OpenReadOnlyConnectionAsync(project, connConfig, ct, pending.Database);
            using (tunnel)
            await using (conn)
            {
                await using var tx = await provider.BeginReadOnlyTransactionAsync(conn, ct);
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

        // Resolve provider & endpoint-scoped credentials (NEVER reuse a secret across different providers or origins)
        var (storedPublic, storedKey, boundProvider, boundOrigin) = _appDb.GetAiSettingsWithKey();
        var rawProvider = (req.ProviderSettings?.Provider ?? storedPublic.Provider ?? "openai").Trim().ToLowerInvariant();
        var provider = AppDatabase.NormalizeProvider(rawProvider);
        var model = req.ProviderSettings?.Model ?? storedPublic.Model ?? DefaultModelFor(rawProvider);
        var baseUrl = req.ProviderSettings?.BaseUrl ?? storedPublic.BaseUrl ?? AppDatabase.DefaultBaseUrlForProvider(rawProvider);
        var resolvedOrigin = AppDatabase.NormalizeOrigin(baseUrl);

        string? apiKey = null;
        if (!string.IsNullOrWhiteSpace(req.ProviderSettings?.ApiKey))
        {
            apiKey = req.ProviderSettings.ApiKey;
        }
        else if (!string.IsNullOrWhiteSpace(storedKey) &&
                 string.Equals(AppDatabase.NormalizeProvider(boundProvider), provider, StringComparison.OrdinalIgnoreCase) &&
                 !string.IsNullOrWhiteSpace(resolvedOrigin) &&
                 string.Equals(boundOrigin, resolvedOrigin, StringComparison.OrdinalIgnoreCase))
        {
            apiKey = storedKey;
        }
        else
        {
            apiKey = FallbackEnvApiKeyForOfficialOrigin(provider, resolvedOrigin);
        }

        // Allow keyless requests for `custom` (e.g. local Ollama / LM Studio) when a valid baseUrl is configured
        var requiresApiKey = provider is "openai" or "anthropic" or "gemini" or "openrouter";
        var missingBaseUrl = string.IsNullOrWhiteSpace(baseUrl) || resolvedOrigin is null;

        if (missingBaseUrl || (requiresApiKey && string.IsNullOrWhiteSpace(apiKey)))
        {
            await onEvent("fallback", true);
            await RunLocalFallbackAsync(req, conn, effectiveDb, schema, contextUsed, onEvent, ct);
            return;
        }

        var samplingSupported = conn is not null && _queryExec.SupportsDatabaseEnforcedReadOnly(conn.Kind);

        switch (provider)
        {
            case "anthropic":
                await RunAnthropicWithToolsAsync(req, conn, effectiveDb, schema, samplingSupported, systemPrompt.ToString(), baseUrl, model, apiKey!, onEvent, ct);
                break;
            case "gemini":
                await RunGeminiStreamAsync(req, systemPrompt.ToString(), baseUrl, model, apiKey!, onEvent, ct);
                break;
            case "openai":
                await RunOpenAiResponsesWithToolsAsync(req, conn, effectiveDb, schema, samplingSupported, systemPrompt.ToString(), baseUrl, model, apiKey!, onEvent, ct);
                break;
            default:
                await RunOpenAiCompatibleWithToolsAsync(req, conn, effectiveDb, schema, samplingSupported, systemPrompt.ToString(), baseUrl, model, apiKey, onEvent, ct);
                break;
        }
    }

    private static bool IsReasoningStyleModel(string model)
    {
        var normalized = model.Trim().ToLowerInvariant();
        var slashIdx = normalized.LastIndexOf('/');
        if (slashIdx >= 0 && slashIdx < normalized.Length - 1)
        {
            normalized = normalized[(slashIdx + 1)..];
        }
        return normalized.StartsWith("o1", StringComparison.Ordinal) ||
               normalized.StartsWith("o3", StringComparison.Ordinal) ||
               normalized.StartsWith("o4", StringComparison.Ordinal) ||
               normalized.StartsWith("gpt-5", StringComparison.Ordinal) ||
               normalized.StartsWith("gpt-6", StringComparison.Ordinal);
    }

    private async Task RunOpenAiResponsesWithToolsAsync(
        AiChatRequest req,
        ConnectionConfig? conn,
        string? effectiveDb,
        DatabaseSchemaResponse? schema,
        bool samplingSupported,
        string systemPrompt,
        string baseUrl,
        string model,
        string apiKey,
        Func<string, object, Task> onEvent,
        CancellationToken ct)
    {
        var input = req.Messages
            .Select(m => (object)new { role = m.Role, content = m.Content })
            .ToList();
        var tools = BuildOpenAiResponsesToolDefinitions(req.ExposureMode, schema is not null, conn is not null, samplingSupported);

        for (var round = 0; round < 4; round++)
        {
            var allowToolsThisRound = tools.Count > 0 && round < 3;
            using var httpReq = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl.TrimEnd('/')}/responses");
            if (!string.IsNullOrWhiteSpace(apiKey))
            {
                httpReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
            }

            var bodyObj = allowToolsThisRound
                ? (object)new
                {
                    model,
                    instructions = systemPrompt,
                    input,
                    tools,
                    store = false,
                    include = new[] { "reasoning.encrypted_content" },
                    stream = true
                }
                : new
                {
                    model,
                    instructions = systemPrompt,
                    input,
                    store = false,
                    include = new[] { "reasoning.encrypted_content" },
                    stream = true
                };

            httpReq.Content = new StringContent(JsonSerializer.Serialize(bodyObj), Encoding.UTF8, "application/json");

            using var res = await CreateHttpClient().SendAsync(httpReq, HttpCompletionOption.ResponseHeadersRead, ct);
            if (res.StatusCode == System.Net.HttpStatusCode.NotFound && round == 0)
            {
                // Proxy or older OpenAI-compatible gateway without /v1/responses -> fall back to /v1/chat/completions
                await RunOpenAiCompatibleWithToolsAsync(req, conn, effectiveDb, schema, samplingSupported, systemPrompt, baseUrl, model, apiKey, onEvent, ct);
                return;
            }

            if (!res.IsSuccessStatusCode)
            {
                var errBody = await res.Content.ReadAsStringAsync(ct);
                await onEvent("delta", FormatProviderError("OpenAI", (int)res.StatusCode, errBody));
                return;
            }

            var pendingCallsByItemId = new Dictionary<string, (string CallId, string Name, StringBuilder Args)>(StringComparer.Ordinal);
            var completedOutputItems = new List<(int Order, JsonElement Item)>();
            var completedCalls = new List<(string CallId, string Name, string Arguments)>();
            var completedCallIds = new HashSet<string>(StringComparer.Ordinal);
            var responseCompleted = false;
            var emittedAnyText = false;
            var fallbackOrder = 0;

            await using var stream = await res.Content.ReadAsStreamAsync(ct);
            using var reader = new StreamReader(stream);
            string? line;
            while ((line = await reader.ReadLineAsync(ct)) is not null)
            {
                if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
                var data = line[5..].Trim();
                if (string.IsNullOrEmpty(data) || data == "[DONE]") break;

                using var doc = JsonDocument.Parse(data);
                var root = doc.RootElement;
                var type = root.TryGetProperty("type", out var typeProp) && typeProp.ValueKind == JsonValueKind.String
                    ? typeProp.GetString()
                    : null;

                if (type == "response.output_text.delta")
                {
                    if (root.TryGetProperty("delta", out var deltaProp) && deltaProp.ValueKind == JsonValueKind.String)
                    {
                        var chunk = deltaProp.GetString();
                        if (!string.IsNullOrEmpty(chunk))
                        {
                            emittedAnyText = true;
                            await onEvent("delta", chunk);
                        }
                    }
                }
                else if (type == "response.output_item.added" && root.TryGetProperty("item", out var addedItem))
                {
                    if (addedItem.TryGetProperty("type", out var itemType) && itemType.GetString() == "function_call")
                    {
                        var itemId = addedItem.TryGetProperty("id", out var idP) ? idP.GetString() ?? "" : "";
                        var callId = addedItem.TryGetProperty("call_id", out var cidP) ? cidP.GetString() ?? itemId : itemId;
                        var name = addedItem.TryGetProperty("name", out var nP) ? nP.GetString() ?? "" : "";
                        var initialArgs = addedItem.TryGetProperty("arguments", out var aP) && aP.ValueKind == JsonValueKind.String
                            ? aP.GetString() ?? ""
                            : "";
                        if (!string.IsNullOrEmpty(itemId))
                        {
                            pendingCallsByItemId[itemId] = (callId, name, new StringBuilder(initialArgs));
                        }
                    }
                }
                else if (type == "response.function_call_arguments.delta")
                {
                    var itemId = root.TryGetProperty("item_id", out var idP) ? idP.GetString() ?? "" : "";
                    var deltaArgs = root.TryGetProperty("delta", out var dP) && dP.ValueKind == JsonValueKind.String
                        ? dP.GetString() ?? ""
                        : "";
                    if (!string.IsNullOrEmpty(itemId) && pendingCallsByItemId.TryGetValue(itemId, out var entry))
                    {
                        entry.Args.Append(deltaArgs);
                    }
                }
                else if (type == "response.output_item.done" && root.TryGetProperty("item", out var doneItem))
                {
                    var order = root.TryGetProperty("output_index", out var oiProp) && oiProp.TryGetInt32(out var oi)
                        ? oi
                        : fallbackOrder++;
                    completedOutputItems.Add((order, doneItem.Clone()));

                    if (doneItem.TryGetProperty("type", out var itemType) && itemType.GetString() == "function_call")
                    {
                        var itemId = doneItem.TryGetProperty("id", out var idP) ? idP.GetString() ?? "" : "";
                        var callId = doneItem.TryGetProperty("call_id", out var cidP) ? cidP.GetString() ?? itemId : itemId;
                        var name = doneItem.TryGetProperty("name", out var nP) ? nP.GetString() ?? "" : "";
                        var args = doneItem.TryGetProperty("arguments", out var aP) && aP.ValueKind == JsonValueKind.String
                            ? aP.GetString() ?? "{}"
                            : (pendingCallsByItemId.TryGetValue(itemId, out var buffered) ? buffered.Args.ToString() : "{}");

                        if (!string.IsNullOrEmpty(callId) && completedCallIds.Add(callId))
                        {
                            completedCalls.Add((callId, name, string.IsNullOrWhiteSpace(args) ? "{}" : args));
                        }
                        if (!string.IsNullOrEmpty(itemId)) pendingCallsByItemId.Remove(itemId);
                    }
                }
                else if (type == "response.completed")
                {
                    responseCompleted = true;
                    if (root.TryGetProperty("response", out var respObj) &&
                        respObj.ValueKind == JsonValueKind.Object &&
                        respObj.TryGetProperty("output", out var outputArr) &&
                        outputArr.ValueKind == JsonValueKind.Array &&
                        outputArr.GetArrayLength() > 0)
                    {
                        // Authoritative ordered output items from response.completed (preserves reasoning + function_call order)
                        completedOutputItems.Clear();
                        completedCalls.Clear();
                        completedCallIds.Clear();
                        var idx = 0;
                        foreach (var outItem in outputArr.EnumerateArray())
                        {
                            var cloned = outItem.Clone();
                            completedOutputItems.Add((idx++, cloned));
                            if (cloned.TryGetProperty("type", out var itemType) && itemType.GetString() == "function_call")
                            {
                                var itemId = cloned.TryGetProperty("id", out var idP) ? idP.GetString() ?? "" : "";
                                var callId = cloned.TryGetProperty("call_id", out var cidP) ? cidP.GetString() ?? itemId : itemId;
                                var name = cloned.TryGetProperty("name", out var nP) ? nP.GetString() ?? "" : "";
                                var args = cloned.TryGetProperty("arguments", out var aP) && aP.ValueKind == JsonValueKind.String
                                    ? aP.GetString() ?? "{}"
                                    : "{}";
                                if (!string.IsNullOrEmpty(callId) && completedCallIds.Add(callId))
                                {
                                    completedCalls.Add((callId, name, string.IsNullOrWhiteSpace(args) ? "{}" : args));
                                }
                            }
                        }
                    }
                }
                else if (type == "response.incomplete")
                {
                    var reason = ExtractResponsesIncompleteReason(root);
                    var prefix = emittedAnyText ? "\n\n" : string.Empty;
                    await onEvent("delta", $"{prefix}OpenAI response ended incomplete ({reason}). Pending tool calls were not executed.");
                    return;
                }
                else if (type == "error" || type == "response.failed")
                {
                    var msg = ExtractResponsesStreamError(root);
                    if (!string.IsNullOrWhiteSpace(msg))
                    {
                        var prefix = emittedAnyText ? "\n\n" : string.Empty;
                        await onEvent("delta", $"{prefix}OpenAI error: {msg}");
                    }
                    return;
                }
            }

            // Never dispatch unfinalized or interrupted tool calls when the stream ended before response.completed
            if (!responseCompleted)
            {
                if (pendingCallsByItemId.Count > 0 || completedCalls.Count > 0 || !emittedAnyText)
                {
                    var prefix = emittedAnyText ? "\n\n" : string.Empty;
                    await onEvent("delta", $"{prefix}OpenAI response stream was interrupted before completion. Pending tool calls were not executed.");
                }
                return;
            }

            if (completedCalls.Count == 0)
            {
                return;
            }

            // Replay all completed response output items (including reasoning items and function_calls) in exact order
            foreach (var (_, outItem) in completedOutputItems.OrderBy(x => x.Order))
            {
                input.Add(outItem);
            }

            var approvalsIssued = 0;
            foreach (var call in completedCalls)
            {
                var (toolOutput, trace, approvalReq) = await ExecuteToolAsync(
                    call.Name, call.Arguments, req, conn, effectiveDb, schema, samplingSupported, ct);
                await onEvent("tool", trace);
                if (approvalReq is not null)
                {
                    await onEvent("approval_required", approvalReq);
                    approvalsIssued++;
                }

                input.Add(new
                {
                    type = "function_call_output",
                    call_id = call.CallId,
                    output = toolOutput
                });
            }

            if (approvalsIssued > 0)
            {
                await onEvent("delta", $"\n\nPlease approve or deny the {approvalsIssued} read-only sampling request(s) below.");
                return;
            }
        }
    }

    private static string ExtractResponsesIncompleteReason(JsonElement root)
    {
        if (root.TryGetProperty("response", out var resp) && resp.ValueKind == JsonValueKind.Object &&
            resp.TryGetProperty("incomplete_details", out var details) && details.ValueKind == JsonValueKind.Object &&
            details.TryGetProperty("reason", out var reason) && reason.ValueKind == JsonValueKind.String)
        {
            return reason.GetString() ?? "unknown";
        }
        return "stream incomplete";
    }

    private static string? ExtractResponsesStreamError(JsonElement root)
    {
        if (root.TryGetProperty("error", out var err) && err.ValueKind == JsonValueKind.Object &&
            err.TryGetProperty("message", out var msg) && msg.ValueKind == JsonValueKind.String)
        {
            return msg.GetString();
        }
        if (root.TryGetProperty("response", out var resp) && resp.ValueKind == JsonValueKind.Object &&
            resp.TryGetProperty("error", out var respErr) && respErr.ValueKind == JsonValueKind.Object &&
            respErr.TryGetProperty("message", out var respMsg) && respMsg.ValueKind == JsonValueKind.String)
        {
            return respMsg.GetString();
        }
        if (root.TryGetProperty("message", out var topMsg) && topMsg.ValueKind == JsonValueKind.String)
        {
            return topMsg.GetString();
        }
        return null;
    }

    private async Task RunOpenAiCompatibleWithToolsAsync(
        AiChatRequest req,
        ConnectionConfig? conn,
        string? effectiveDb,
        DatabaseSchemaResponse? schema,
        bool samplingSupported,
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

        var tools = BuildOpenAiToolDefinitions(req.ExposureMode, schema is not null, conn is not null, samplingSupported);

        var forceReasoningNone = false;
        var omitTemperature = IsReasoningStyleModel(model);

        for (var round = 0; round < 4; round++)
        {
            var allowToolsThisRound = tools.Count > 0 && round < 3;
            HttpResponseMessage? res = null;
            string? errBody = null;

            for (var attempt = 0; attempt < 2; attempt++)
            {
                using var httpReq = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl.TrimEnd('/')}/chat/completions");
                if (!string.IsNullOrWhiteSpace(apiKey))
                {
                    httpReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
                }
                if (Uri.TryCreate(baseUrl, UriKind.Absolute, out var endpointUri) &&
                    endpointUri.Host.EndsWith("openrouter.ai", StringComparison.OrdinalIgnoreCase))
                {
                    httpReq.Headers.TryAddWithoutValidation("HTTP-Referer", "https://github.com/kriserickson/db-explorer");
                    httpReq.Headers.TryAddWithoutValidation("X-Title", "DB Explorer");
                }

                var payload = new Dictionary<string, object?>
                {
                    ["model"] = model,
                    ["messages"] = messages,
                    ["stream"] = true
                };
                if (!omitTemperature)
                {
                    payload["temperature"] = 0.2;
                }
                if (allowToolsThisRound)
                {
                    payload["tools"] = tools;
                }
                if (forceReasoningNone)
                {
                    payload["reasoning_effort"] = "none";
                }

                httpReq.Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json");
                res = await CreateHttpClient().SendAsync(httpReq, HttpCompletionOption.ResponseHeadersRead, ct);
                if (res.IsSuccessStatusCode) break;

                errBody = await res.Content.ReadAsStringAsync(ct);
                var canRetryReasoning = attempt == 0 && (int)res.StatusCode == 400 &&
                    (errBody.Contains("reasoning_effort", StringComparison.OrdinalIgnoreCase) ||
                     errBody.Contains("temperature", StringComparison.OrdinalIgnoreCase));
                if (canRetryReasoning)
                {
                    if (errBody.Contains("reasoning_effort", StringComparison.OrdinalIgnoreCase)) forceReasoningNone = true;
                    if (errBody.Contains("temperature", StringComparison.OrdinalIgnoreCase)) omitTemperature = true;
                    res.Dispose();
                    res = null;
                    continue;
                }
                break;
            }

            using var finalRes = res!;
            if (!finalRes.IsSuccessStatusCode)
            {
                await onEvent("delta", FormatProviderError("AI provider", (int)finalRes.StatusCode, errBody ?? string.Empty));
                return;
            }

            var toolCallsByIndex = new Dictionary<int, (string Id, string Name, StringBuilder Args)>();
            var assistantText = new StringBuilder();

            await using var stream = await finalRes.Content.ReadAsStreamAsync(ct);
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

            var approvalsIssued = 0;
            foreach (var call in orderedCalls)
            {
                var (toolOutput, trace, approvalReq) = await ExecuteToolAsync(
                    call.Name, call.Args.ToString(), req, conn, effectiveDb, schema, samplingSupported, ct);
                await onEvent("tool", trace);
                if (approvalReq is not null)
                {
                    await onEvent("approval_required", approvalReq);
                    approvalsIssued++;
                }
                messages.Add(new { role = "tool", tool_call_id = call.Id, content = toolOutput });
            }

            if (approvalsIssued > 0)
            {
                await onEvent("delta", $"\n\nPlease approve or deny the {approvalsIssued} read-only sampling request(s) below.");
                return;
            }
        }
    }

    private async Task RunAnthropicWithToolsAsync(
        AiChatRequest req,
        ConnectionConfig? conn,
        string? effectiveDb,
        DatabaseSchemaResponse? schema,
        bool samplingSupported,
        string systemPrompt,
        string baseUrl,
        string model,
        string apiKey,
        Func<string, object, Task> onEvent,
        CancellationToken ct)
    {
        var messages = req.Messages.Select(m => (object)new { role = m.Role, content = m.Content }).ToList();
        var tools = BuildAnthropicToolDefinitions(req.ExposureMode, schema is not null, conn is not null, samplingSupported);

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
            var approvalsIssued = 0;
            foreach (var call in toolUses)
            {
                var (toolOutput, trace, approvalReq) = await ExecuteToolAsync(
                    call.Name, call.Args.ToString(), req, conn, effectiveDb, schema, samplingSupported, ct);
                await onEvent("tool", trace);
                if (approvalReq is not null)
                {
                    await onEvent("approval_required", approvalReq);
                    approvalsIssued++;
                }
                toolResults.Add(new { type = "tool_result", tool_use_id = call.Id, content = toolOutput });
            }

            if (approvalsIssued > 0)
            {
                await onEvent("delta", $"\n\nPlease approve or deny the {approvalsIssued} read-only sampling request(s) below.");
                return;
            }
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
        bool samplingSupported,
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
                if (!samplingSupported)
                {
                    return (
                        $"Read-only sampling is disabled for {conn.Kind} because database-enforced read-only transactions are not guaranteed on writable logins.",
                        new AiToolTrace("sample_query", "blocked", "read-only not enforced"),
                        null
                    );
                }
                var sql = root.TryGetProperty("sql", out var qp) ? qp.GetString() ?? "" : "";
                var reason = root.TryGetProperty("reason", out var rp) ? rp.GetString() ?? "Inspect sample values" : "Inspect sample values";
                if (!QueryExecutionService.IsSingleReadOnlySelect(sql))
                {
                    return ("Blocked: sample_query only allows a single read-only SELECT statement.", new AiToolTrace("sample_query", "blocked", "non-SELECT"), null);
                }
                var approvalReq = RegisterSamplingApproval(req.ProjectId, conn, effectiveDb, sql, reason);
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

    private AiSamplingApprovalRequest RegisterSamplingApproval(
        string projectId,
        ConnectionConfig conn,
        string? effectiveDb,
        string sql,
        string reason)
    {
        var approvalId = $"apr_{Guid.NewGuid():N}";
        var fingerprint = ComputeTargetFingerprint(conn, effectiveDb);
        var targetSummary = BuildTargetSummary(conn, effectiveDb);

        _pendingApprovals[approvalId] = new PendingSamplingApproval(
            approvalId,
            projectId,
            conn.Id,
            effectiveDb,
            sql,
            reason,
            fingerprint,
            targetSummary,
            DateTimeOffset.UtcNow
        );

        return new AiSamplingApprovalRequest(approvalId, sql, reason, conn.Id, effectiveDb, targetSummary);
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

        if (tableList.Count > 0)
        {
            await onEvent("tool", new AiToolTrace("list_tables", "local schema cache", $"{tableList.Count} object(s)"));
        }

        var firstTable = SelectRelevantTables(tableList, lastPrompt, 1).FirstOrDefault()
                         ?? tableList.FirstOrDefault(o => o.ObjectType == "TABLE");
        var quotedFirstTable = firstTable is null
            ? null
            : QuoteDialectIdentifier(conn?.Kind ?? DatabaseKind.Sqlite, firstTable.Name);
        var sampleSql = firstTable is not null
            ? conn?.Kind switch
            {
                DatabaseKind.SqlServer => $"SELECT TOP 50 {string.Join(", ", firstTable.Columns.Select(c => QuoteDialectIdentifier(DatabaseKind.SqlServer, c.Name)))}\nFROM {quotedFirstTable};",
                DatabaseKind.Firebird => $"SELECT FIRST 50 {string.Join(", ", firstTable.Columns.Select(c => QuoteDialectIdentifier(DatabaseKind.Firebird, c.Name)))}\nFROM {quotedFirstTable};",
                _ => $"SELECT {string.Join(", ", firstTable.Columns.Select(c => QuoteDialectIdentifier(conn?.Kind ?? DatabaseKind.Sqlite, c.Name)))}\nFROM {quotedFirstTable}\nLIMIT 50;"
            }
            : "SELECT 1;";

        var samplingBlockedNote = string.Empty;
        if (req.ExposureMode == AiExposureMode.ReadOnlySampling &&
            conn is not null &&
            firstTable is not null &&
            Regex.IsMatch(lastPrompt, @"\b(sample|example|preview|values|rows)\b", RegexOptions.IgnoreCase))
        {
            if (_queryExec.SupportsDatabaseEnforcedReadOnly(conn.Kind))
            {
                var probeSql = conn.Kind switch
                {
                    DatabaseKind.Firebird => $"SELECT FIRST 5 * FROM {quotedFirstTable};",
                    _ => $"SELECT * FROM {quotedFirstTable} LIMIT 5;"
                };
                var approvalReq = RegisterSamplingApproval(
                    req.ProjectId, conn, effectiveDb, probeSql, $"Inspect up to 5 sample rows from {firstTable.Name}");
                await onEvent("approval_required", approvalReq);
            }
            else
            {
                samplingBlockedNote = $"\n- **Sampling Notice:** Database-enforced read-only sampling is disabled for `{conn.Kind}` connections.";
            }
        }

        var errorHint = req.ExposureMode >= AiExposureMode.SchemaAndDiagnostics && !string.IsNullOrWhiteSpace(req.LastError)
            ? $"\n- **Captured SQL Error:** `{req.LastError}`"
            : string.Empty;

        var tableSummary = tableList.Count > 0
            ? string.Join(", ", tableList.Take(8).Select(o => o.Name))
            : "(run a query or refresh schema first)";

        var reply = $"""
            **Offline Schema-Aware Preview** *(Configure OpenAI, Anthropic, Gemini, OpenRouter, or an OpenAI-compatible endpoint like Ollama / LM Studio in Settings → AI Assistant)*

            - **Exposure Tier:** `{req.ExposureMode}`
            - **Loaded Context:** {(contextUsed.Count > 0 ? string.Join(" · ", contextUsed) : "None")}{errorHint}{samplingBlockedNote}
            - **Known Tables:** {tableSummary}

            ```sql
            {sampleSql}
            ```
            """;

        const int chunkSize = 48;
        for (var i = 0; i < reply.Length; i += chunkSize)
        {
            ct.ThrowIfCancellationRequested();
            var len = Math.Min(chunkSize, reply.Length - i);
            await onEvent("delta", reply.Substring(i, len));
        }
    }

    private static string ComputeTargetFingerprint(ConnectionConfig conn, string? effectiveDb)
    {
        var canonical = JsonSerializer.Serialize(new
        {
            conn.Kind,
            Host = conn.Host?.Trim().ToLowerInvariant(),
            conn.Port,
            FilePath = string.IsNullOrWhiteSpace(conn.FilePath) ? null : Path.GetFullPath(conn.FilePath).ToLowerInvariant(),
            Database = effectiveDb?.Trim().ToLowerInvariant(),
            Username = conn.Username?.Trim(),
            conn.SshProfileId,
            conn.SqlServerAuthMode
        });
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(canonical)));
    }

    private static string BuildTargetSummary(ConnectionConfig conn, string? effectiveDb)
    {
        if (conn.Kind is DatabaseKind.Sqlite or DatabaseKind.Firebird)
        {
            var path = conn.FilePath ?? effectiveDb ?? "(unknown)";
            return $"{conn.Name} ({conn.Kind} · {path})";
        }
        var hostPart = conn.Port is > 0 ? $"{conn.Host}:{conn.Port}" : (conn.Host ?? "localhost");
        var dbPart = string.IsNullOrWhiteSpace(effectiveDb) ? string.Empty : $" / {effectiveDb}";
        return $"{conn.Name} ({conn.Kind} · {hostPart}{dbPart})";
    }

    private static string QuoteDialectIdentifier(DatabaseKind kind, string ident) => kind switch
    {
        DatabaseKind.MySql => $"`{ident.Replace("`", "``")}`",
        DatabaseKind.SqlServer => $"[{ident.Replace("]", "]]")}]",
        _ => $"\"{ident.Replace("\"", "\"\"")}\""
    };

    private static List<object> BuildOpenAiResponsesToolDefinitions(AiExposureMode mode, bool hasSchema, bool hasConn, bool samplingSupported)
    {
        var list = new List<object>();
        if (hasSchema)
        {
            list.Add(new
            {
                type = "function",
                name = "list_tables",
                description = "Search tables and views in the cached database schema (zero row data).",
                parameters = new { type = "object", properties = new { search = new { type = "string" } } }
            });
            list.Add(new
            {
                type = "function",
                name = "describe_table",
                description = "Get columns, data types, PKs, nullability, and FKs for a table.",
                parameters = new
                {
                    type = "object",
                    properties = new { table = new { type = "string" }, schema = new { type = "string" } },
                    required = new[] { "table" }
                }
            });
            list.Add(new
            {
                type = "function",
                name = "find_relationships",
                description = "Find inbound and outbound foreign key relationships for a table.",
                parameters = new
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
                type = "function",
                name = "explain_query",
                description = "Run read-only EXPLAIN on a single SELECT statement.",
                parameters = new
                {
                    type = "object",
                    properties = new { sql = new { type = "string" } },
                    required = new[] { "sql" }
                }
            });
        }

        if (hasConn && samplingSupported && mode == AiExposureMode.ReadOnlySampling)
        {
            list.Add(new
            {
                type = "function",
                name = "sample_query",
                description = "Request user approval to run a capped 5-row database-enforced read-only SELECT sample query.",
                parameters = new
                {
                    type = "object",
                    properties = new { sql = new { type = "string" }, reason = new { type = "string" } },
                    required = new[] { "sql", "reason" }
                }
            });
        }

        return list;
    }

    private static List<object> BuildOpenAiToolDefinitions(AiExposureMode mode, bool hasSchema, bool hasConn, bool samplingSupported)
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

        if (hasConn && samplingSupported && mode == AiExposureMode.ReadOnlySampling)
        {
            list.Add(new
            {
                type = "function",
                function = new
                {
                    name = "sample_query",
                    description = "Request user approval to run a capped 5-row database-enforced read-only SELECT sample query.",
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

    private static List<object> BuildAnthropicToolDefinitions(AiExposureMode mode, bool hasSchema, bool hasConn, bool samplingSupported)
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

        if (hasConn && samplingSupported && mode == AiExposureMode.ReadOnlySampling)
        {
            list.Add(new
            {
                name = "sample_query",
                description = "Request user approval to run a capped 5-row database-enforced read-only SELECT sample query.",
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

    public async Task<AiTestResponse> TestConnectionAsync(AiTestRequest req, CancellationToken ct)
    {
        var sw = Stopwatch.StartNew();
        var (storedPublic, storedKey, boundProvider, boundOrigin) = _appDb.GetAiSettingsWithKey();
        var rawProvider = (!string.IsNullOrWhiteSpace(req.Provider) ? req.Provider : storedPublic.Provider ?? "openai")
            .Trim().ToLowerInvariant();
        var provider = AppDatabase.NormalizeProvider(rawProvider);
        var sameStoredProvider = string.Equals(AppDatabase.NormalizeProvider(boundProvider), provider, StringComparison.OrdinalIgnoreCase);
        // Always test the model explicitly supplied in the request (never silently fall back to a saved model when blank/null)
        var model = (req.Model ?? string.Empty).Trim();
        var baseUrl = !string.IsNullOrWhiteSpace(req.BaseUrl)
            ? req.BaseUrl.Trim()
            : rawProvider == "ollama"
                ? "http://localhost:11434/v1"
                : sameStoredProvider
                    ? (storedPublic.BaseUrl ?? AppDatabase.DefaultBaseUrlForProvider(rawProvider))
                    : AppDatabase.DefaultBaseUrlForProvider(rawProvider);
        var resolvedOrigin = AppDatabase.NormalizeOrigin(baseUrl);

        if (string.IsNullOrWhiteSpace(model))
        {
            sw.Stop();
            return new AiTestResponse(false, "Select or enter a model first (click Refresh to load available models).", sw.ElapsedMilliseconds, null, provider, null);
        }

        string? apiKey = null;
        if (!string.IsNullOrWhiteSpace(req.ApiKey))
        {
            apiKey = req.ApiKey.Trim();
        }
        else if (!string.IsNullOrWhiteSpace(storedKey) &&
                 string.Equals(AppDatabase.NormalizeProvider(boundProvider), provider, StringComparison.OrdinalIgnoreCase) &&
                 !string.IsNullOrWhiteSpace(resolvedOrigin) &&
                 string.Equals(boundOrigin, resolvedOrigin, StringComparison.OrdinalIgnoreCase))
        {
            apiKey = storedKey;
        }
        else
        {
            apiKey = FallbackEnvApiKeyForOfficialOrigin(provider, resolvedOrigin);
        }

        if (string.IsNullOrWhiteSpace(baseUrl) || resolvedOrigin is null)
        {
            sw.Stop();
            return new AiTestResponse(false, "A valid Base URL is required to test the AI endpoint.", sw.ElapsedMilliseconds, null, provider, model);
        }

        var requiresApiKey = provider is "openai" or "anthropic" or "gemini" or "openrouter";
        if (requiresApiKey && string.IsNullOrWhiteSpace(apiKey))
        {
            sw.Stop();
            return new AiTestResponse(false, $"An API key is required for {provider}.", sw.ElapsedMilliseconds, null, provider, model);
        }

        try
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(20));

            using var client = CreateHttpClient();
            var trimmedBase = baseUrl.TrimEnd('/');
            string? replyText;

            if (provider == "anthropic")
            {
                using var httpReq = new HttpRequestMessage(HttpMethod.Post, $"{trimmedBase}/messages");
                httpReq.Headers.Add("x-api-key", apiKey!);
                httpReq.Headers.Add("anthropic-version", "2023-06-01");
                httpReq.Content = new StringContent(JsonSerializer.Serialize(new
                {
                    model,
                    max_tokens = 32,
                    messages = new[] { new { role = "user", content = "Hi" } }
                }), Encoding.UTF8, "application/json");

                using var res = await client.SendAsync(httpReq, timeoutCts.Token);
                var body = await res.Content.ReadAsStringAsync(timeoutCts.Token);
                if (!res.IsSuccessStatusCode)
                {
                    sw.Stop();
                    return new AiTestResponse(false, FormatProviderError("Anthropic", (int)res.StatusCode, body), sw.ElapsedMilliseconds, null, provider, model);
                }

                replyText = ExtractAnthropicText(body);
            }
            else if (provider == "gemini")
            {
                var url = $"{trimmedBase}/models/{model}:generateContent?key={Uri.EscapeDataString(apiKey!)}";
                using var httpReq = new HttpRequestMessage(HttpMethod.Post, url)
                {
                    Content = new StringContent(JsonSerializer.Serialize(new
                    {
                        contents = new[]
                        {
                            new { role = "user", parts = new[] { new { text = "Hi" } } }
                        }
                    }), Encoding.UTF8, "application/json")
                };

                using var res = await client.SendAsync(httpReq, timeoutCts.Token);
                var body = await res.Content.ReadAsStringAsync(timeoutCts.Token);
                if (!res.IsSuccessStatusCode)
                {
                    sw.Stop();
                    return new AiTestResponse(false, FormatProviderError("Gemini", (int)res.StatusCode, body), sw.ElapsedMilliseconds, null, provider, model);
                }

                replyText = ExtractGeminiText(body);
            }
            else if (provider == "openai")
            {
                using var httpReq = new HttpRequestMessage(HttpMethod.Post, $"{trimmedBase}/responses");
                httpReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey!);
                httpReq.Content = new StringContent(JsonSerializer.Serialize(new
                {
                    model,
                    input = "Hi",
                    store = false
                }), Encoding.UTF8, "application/json");

                using var res = await client.SendAsync(httpReq, timeoutCts.Token);
                if (res.StatusCode == System.Net.HttpStatusCode.NotFound)
                {
                    // Fallback to /chat/completions if a custom gateway does not expose /responses
                    using var fallbackReq = new HttpRequestMessage(HttpMethod.Post, $"{trimmedBase}/chat/completions");
                    fallbackReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey!);
                    fallbackReq.Content = new StringContent(JsonSerializer.Serialize(new
                    {
                        model,
                        messages = new[] { new { role = "user", content = "Hi" } },
                        stream = false
                    }), Encoding.UTF8, "application/json");

                    using var fallbackRes = await client.SendAsync(fallbackReq, timeoutCts.Token);
                    var fallbackBody = await fallbackRes.Content.ReadAsStringAsync(timeoutCts.Token);
                    if (!fallbackRes.IsSuccessStatusCode)
                    {
                        sw.Stop();
                        return new AiTestResponse(false, FormatProviderError("OpenAI", (int)fallbackRes.StatusCode, fallbackBody), sw.ElapsedMilliseconds, null, provider, model);
                    }
                    replyText = ExtractOpenAiText(fallbackBody);
                }
                else
                {
                    var body = await res.Content.ReadAsStringAsync(timeoutCts.Token);
                    if (!res.IsSuccessStatusCode)
                    {
                        sw.Stop();
                        return new AiTestResponse(false, FormatProviderError("OpenAI", (int)res.StatusCode, body), sw.ElapsedMilliseconds, null, provider, model);
                    }
                    replyText = ExtractOpenAiResponsesText(body);
                }
            }
            else
            {
                using var httpReq = new HttpRequestMessage(HttpMethod.Post, $"{trimmedBase}/chat/completions");
                if (!string.IsNullOrWhiteSpace(apiKey))
                {
                    httpReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
                }
                if (Uri.TryCreate(baseUrl, UriKind.Absolute, out var endpointUri) &&
                    endpointUri.Host.EndsWith("openrouter.ai", StringComparison.OrdinalIgnoreCase))
                {
                    httpReq.Headers.TryAddWithoutValidation("HTTP-Referer", "https://github.com/kriserickson/db-explorer");
                    httpReq.Headers.TryAddWithoutValidation("X-Title", "DB Explorer");
                }

                httpReq.Content = new StringContent(JsonSerializer.Serialize(new
                {
                    model,
                    messages = new[] { new { role = "user", content = "Hi" } },
                    stream = false
                }), Encoding.UTF8, "application/json");

                using var res = await client.SendAsync(httpReq, timeoutCts.Token);
                var body = await res.Content.ReadAsStringAsync(timeoutCts.Token);
                if (!res.IsSuccessStatusCode)
                {
                    sw.Stop();
                    return new AiTestResponse(false, FormatProviderError("AI provider", (int)res.StatusCode, body), sw.ElapsedMilliseconds, null, provider, model);
                }

                replyText = ExtractOpenAiText(body);
            }

            sw.Stop();
            if (string.IsNullOrWhiteSpace(replyText))
            {
                return new AiTestResponse(false, "Endpoint responded with HTTP 200 but returned an empty or unrecognized reply.", sw.ElapsedMilliseconds, null, provider, model);
            }

            var preview = replyText.Trim().ReplaceLineEndings(" ");
            if (preview.Length > 140) preview = preview[..137] + "...";

            return new AiTestResponse(true, $"Connected successfully ({sw.ElapsedMilliseconds} ms).", sw.ElapsedMilliseconds, preview, provider, model);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            sw.Stop();
            return new AiTestResponse(false, "AI provider test timed out after 20 seconds.", sw.ElapsedMilliseconds, null, provider, model);
        }
        catch (Exception ex)
        {
            sw.Stop();
            return new AiTestResponse(false, ex.Message, sw.ElapsedMilliseconds, null, provider, model);
        }
    }

    private static string FormatProviderError(string label, int statusCode, string rawBody)
    {
        try
        {
            using var doc = JsonDocument.Parse(rawBody);
            if (doc.RootElement.TryGetProperty("error", out var errProp))
            {
                if (errProp.ValueKind == JsonValueKind.Object &&
                    errProp.TryGetProperty("message", out var msgProp) &&
                    msgProp.ValueKind == JsonValueKind.String)
                {
                    return $"{label} returned HTTP {statusCode}: {msgProp.GetString()}";
                }
                if (errProp.ValueKind == JsonValueKind.String)
                {
                    return $"{label} returned HTTP {statusCode}: {errProp.GetString()}";
                }
            }
        }
        catch
        {
            // Keep raw body fallback
        }

        var snippet = rawBody.Trim();
        if (snippet.Length > 240) snippet = snippet[..237] + "...";
        return $"{label} returned HTTP {statusCode}: {snippet}";
    }

    private static string? ExtractOpenAiResponsesText(string json)
    {
        using var doc = JsonDocument.Parse(json);
        if (doc.RootElement.TryGetProperty("output_text", out var topText) && topText.ValueKind == JsonValueKind.String)
        {
            var s = topText.GetString();
            if (!string.IsNullOrWhiteSpace(s)) return s;
        }
        if (!doc.RootElement.TryGetProperty("output", out var output) || output.ValueKind != JsonValueKind.Array)
            return null;
        var sb = new StringBuilder();
        foreach (var item in output.EnumerateArray())
        {
            if (item.TryGetProperty("content", out var content) && content.ValueKind == JsonValueKind.Array)
            {
                foreach (var part in content.EnumerateArray())
                {
                    if (part.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String)
                    {
                        sb.Append(t.GetString());
                    }
                }
            }
        }
        return sb.Length > 0 ? sb.ToString() : null;
    }

    private static string? ExtractOpenAiText(string json)
    {
        using var doc = JsonDocument.Parse(json);
        if (!doc.RootElement.TryGetProperty("choices", out var choices) || choices.ValueKind != JsonValueKind.Array || choices.GetArrayLength() == 0)
            return null;
        var first = choices[0];
        if (first.TryGetProperty("message", out var msg) && msg.TryGetProperty("content", out var content))
        {
            if (content.ValueKind == JsonValueKind.String) return content.GetString();
            if (content.ValueKind == JsonValueKind.Array)
            {
                var sb = new StringBuilder();
                foreach (var part in content.EnumerateArray())
                {
                    if (part.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String) sb.Append(t.GetString());
                }
                return sb.ToString();
            }
        }
        if (first.TryGetProperty("text", out var textProp) && textProp.ValueKind == JsonValueKind.String)
            return textProp.GetString();
        return null;
    }

    private static string? ExtractAnthropicText(string json)
    {
        using var doc = JsonDocument.Parse(json);
        if (!doc.RootElement.TryGetProperty("content", out var content) || content.ValueKind != JsonValueKind.Array)
            return null;
        var sb = new StringBuilder();
        foreach (var block in content.EnumerateArray())
        {
            if (block.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String)
                sb.Append(t.GetString());
        }
        return sb.ToString();
    }

    private static string? ExtractGeminiText(string json)
    {
        using var doc = JsonDocument.Parse(json);
        if (!doc.RootElement.TryGetProperty("candidates", out var cands) || cands.ValueKind != JsonValueKind.Array || cands.GetArrayLength() == 0)
            return null;
        var content = cands[0].GetProperty("content");
        if (!content.TryGetProperty("parts", out var parts) || parts.ValueKind != JsonValueKind.Array)
            return null;
        var sb = new StringBuilder();
        foreach (var part in parts.EnumerateArray())
        {
            if (part.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String)
                sb.Append(t.GetString());
        }
        return sb.ToString();
    }

    public async Task<AiModelsResponse> ListModelsAsync(AiModelsRequest req, CancellationToken ct)
    {
        var rawProvider = string.IsNullOrWhiteSpace(req.Provider) ? "openai" : req.Provider.Trim().ToLowerInvariant();
        var provider = rawProvider == "ollama" ? "custom" : rawProvider;
        var baseUrl = !string.IsNullOrWhiteSpace(req.BaseUrl)
            ? req.BaseUrl.Trim()
            : rawProvider == "ollama"
                ? "http://localhost:11434/v1"
                : AppDatabase.DefaultBaseUrlForProvider(provider);

        var resolvedOrigin = AppDatabase.NormalizeOrigin(baseUrl);
        var (_, storedKey, boundProvider, boundOrigin) = _appDb.GetAiSettingsWithKey();

        string? apiKey = null;
        if (!string.IsNullOrWhiteSpace(req.ApiKey))
        {
            apiKey = req.ApiKey.Trim();
        }
        else if (!string.IsNullOrWhiteSpace(storedKey) &&
                 string.Equals(AppDatabase.NormalizeProvider(boundProvider), provider, StringComparison.OrdinalIgnoreCase) &&
                 !string.IsNullOrWhiteSpace(resolvedOrigin) &&
                 string.Equals(boundOrigin, resolvedOrigin, StringComparison.OrdinalIgnoreCase))
        {
            apiKey = storedKey;
        }
        else
        {
            apiKey = FallbackEnvApiKeyForOfficialOrigin(provider, resolvedOrigin);
        }

        if (string.IsNullOrWhiteSpace(baseUrl) || resolvedOrigin is null)
        {
            return new AiModelsResponse(provider, "none", [], "Enter a Base URL, then click Refresh to load available models.");
        }

        var needsKeyForListing = provider is "openai" or "anthropic" or "gemini";
        if (needsKeyForListing && string.IsNullOrWhiteSpace(apiKey))
        {
            return new AiModelsResponse(provider, "none", [], "Enter an API key, then click Refresh to load available models.");
        }

        try
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(8));
            var liveModels = await FetchLiveModelsAsync(provider, baseUrl, apiKey, timeoutCts.Token);
            if (liveModels.Count > 0)
            {
                return new AiModelsResponse(provider, "live", liveModels);
            }
            return new AiModelsResponse(provider, "none", [], "Endpoint returned no chat models. Verify your settings or type a model ID manually.");
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            return new AiModelsResponse(provider, "none", [], $"Could not fetch models ({ex.Message}). Click Refresh to retry.");
        }
    }

    private async Task<List<AiModelInfo>> FetchLiveModelsAsync(
        string provider,
        string baseUrl,
        string? apiKey,
        CancellationToken ct)
    {
        var trimmed = baseUrl.TrimEnd('/');
        using var client = CreateHttpClient();

        if (provider == "gemini")
        {
            var url = $"{trimmed}/models?pageSize=100&key={Uri.EscapeDataString(apiKey ?? string.Empty)}";
            using var res = await client.GetAsync(url, ct);
            res.EnsureSuccessStatusCode();
            await using var stream = await res.Content.ReadAsStreamAsync(ct);
            using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: ct);
            var list = new List<AiModelInfo>();
            if (doc.RootElement.TryGetProperty("models", out var arr) && arr.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in arr.EnumerateArray())
                {
                    var methods = item.TryGetProperty("supportedGenerationMethods", out var mProp) && mProp.ValueKind == JsonValueKind.Array
                        ? mProp.EnumerateArray().Select(x => x.GetString()).ToList()
                        : [];
                    if (!methods.Contains("generateContent")) continue;

                    var fullName = item.TryGetProperty("name", out var nProp) ? nProp.GetString() : null;
                    if (string.IsNullOrWhiteSpace(fullName)) continue;
                    var id = fullName.StartsWith("models/", StringComparison.OrdinalIgnoreCase)
                        ? fullName["models/".Length..]
                        : fullName;
                    if (!id.Contains("gemini", StringComparison.OrdinalIgnoreCase)) continue;
                    var display = item.TryGetProperty("displayName", out var dProp) ? dProp.GetString() : null;
                    list.Add(new AiModelInfo(id, display, "live"));
                }
            }
            return list
                .GroupBy(m => m.Id, StringComparer.OrdinalIgnoreCase)
                .Select(g => g.First())
                .OrderByDescending(m => m.Id, StringComparer.OrdinalIgnoreCase)
                .ToList();
        }

        if (provider == "anthropic")
        {
            using var httpReq = new HttpRequestMessage(HttpMethod.Get, $"{trimmed}/models?limit=100");
            if (!string.IsNullOrWhiteSpace(apiKey))
            {
                httpReq.Headers.Add("x-api-key", apiKey);
            }
            httpReq.Headers.Add("anthropic-version", "2023-06-01");
            using var res = await client.SendAsync(httpReq, ct);
            res.EnsureSuccessStatusCode();
            await using var stream = await res.Content.ReadAsStreamAsync(ct);
            using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: ct);
            var list = new List<AiModelInfo>();
            if (doc.RootElement.TryGetProperty("data", out var arr) && arr.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in arr.EnumerateArray())
                {
                    var id = item.TryGetProperty("id", out var idProp) ? idProp.GetString() : null;
                    if (string.IsNullOrWhiteSpace(id)) continue;
                    var display = item.TryGetProperty("display_name", out var dProp) ? dProp.GetString() : null;
                    list.Add(new AiModelInfo(id, display, "live"));
                }
            }
            return list;
        }

        // OpenAI, OpenRouter, and Custom OpenAI-Compatible (/models)
        using var openAiReq = new HttpRequestMessage(HttpMethod.Get, $"{trimmed}/models");
        if (!string.IsNullOrWhiteSpace(apiKey))
        {
            openAiReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
        }
        if (provider == "openrouter")
        {
            openAiReq.Headers.TryAddWithoutValidation("HTTP-Referer", "https://github.com/kriserickson/db-explorer");
            openAiReq.Headers.TryAddWithoutValidation("X-Title", "DB Explorer");
        }

        using var openAiRes = await client.SendAsync(openAiReq, ct);
        openAiRes.EnsureSuccessStatusCode();
        await using var openAiStream = await openAiRes.Content.ReadAsStreamAsync(ct);
        using var openAiDoc = await JsonDocument.ParseAsync(openAiStream, cancellationToken: ct);
        var models = new List<(AiModelInfo Info, long Created)>();

        if (openAiDoc.RootElement.TryGetProperty("data", out var dataArr) && dataArr.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in dataArr.EnumerateArray())
            {
                var id = item.TryGetProperty("id", out var idProp) ? idProp.GetString() : null;
                if (string.IsNullOrWhiteSpace(id)) continue;

                if (provider == "openai" && !IsOpenAiChatModel(id)) continue;

                var display = item.TryGetProperty("name", out var nProp) && nProp.ValueKind == JsonValueKind.String
                    ? nProp.GetString()
                    : null;
                var created = item.TryGetProperty("created", out var cProp) && cProp.ValueKind == JsonValueKind.Number && cProp.TryGetInt64(out var ts)
                    ? ts
                    : 0L;
                models.Add((new AiModelInfo(id, display, "live"), created));
            }
        }

        return models
            .GroupBy(m => m.Info.Id, StringComparer.OrdinalIgnoreCase)
            .Select(g => g.First())
            .OrderByDescending(m => m.Created)
            .ThenBy(m => m.Info.Id, StringComparer.OrdinalIgnoreCase)
            .Select(m => m.Info)
            .ToList();
    }

    private static bool IsOpenAiChatModel(string id)
    {
        var lower = id.ToLowerInvariant();
        if (!(lower.StartsWith("gpt-") || lower.StartsWith("o1") || lower.StartsWith("o3") || lower.StartsWith("o4") || lower.StartsWith("chatgpt-")))
        {
            return false;
        }
        string[] excluded = ["realtime", "audio", "transcribe", "tts", "embedding", "moderation", "image", "dall-e", "whisper", "instruct", "search-preview"];
        return !excluded.Any(ex => lower.Contains(ex, StringComparison.Ordinal));
    }

    public static List<AiModelInfo> GetCuratedModels(string provider) => provider.Trim().ToLowerInvariant() switch
    {
        "openai" =>
        [
            new("gpt-5", "GPT-5", "curated"),
            new("gpt-5-mini", "GPT-5 Mini", "curated"),
            new("gpt-4.1", "GPT-4.1", "curated"),
            new("gpt-4.1-mini", "GPT-4.1 Mini", "curated"),
            new("gpt-4.1-nano", "GPT-4.1 Nano", "curated"),
            new("o4-mini", "o4-mini (Reasoning)", "curated"),
            new("o3", "o3 (Reasoning)", "curated"),
            new("o3-mini", "o3-mini (Reasoning)", "curated"),
            new("gpt-4o", "GPT-4o", "curated"),
            new("gpt-4o-mini", "GPT-4o Mini", "curated"),
        ],
        "anthropic" =>
        [
            new("claude-sonnet-4-5", "Claude Sonnet 4.5", "curated"),
            new("claude-opus-4-1", "Claude Opus 4.1", "curated"),
            new("claude-sonnet-4-20250514", "Claude Sonnet 4", "curated"),
            new("claude-3-7-sonnet-latest", "Claude 3.7 Sonnet", "curated"),
            new("claude-3-5-haiku-latest", "Claude 3.5 Haiku", "curated"),
        ],
        "gemini" =>
        [
            new("gemini-2.5-pro", "Gemini 2.5 Pro", "curated"),
            new("gemini-2.5-flash", "Gemini 2.5 Flash", "curated"),
            new("gemini-2.5-flash-lite", "Gemini 2.5 Flash-Lite", "curated"),
            new("gemini-2.0-flash", "Gemini 2.0 Flash", "curated"),
        ],
        "openrouter" =>
        [
            new("anthropic/claude-sonnet-4", "Anthropic: Claude Sonnet 4", "curated"),
            new("openai/gpt-4.1", "OpenAI: GPT-4.1", "curated"),
            new("openai/gpt-4o-mini", "OpenAI: GPT-4o Mini", "curated"),
            new("google/gemini-2.5-pro", "Google: Gemini 2.5 Pro", "curated"),
            new("google/gemini-2.5-flash", "Google: Gemini 2.5 Flash", "curated"),
            new("deepseek/deepseek-r1", "DeepSeek: R1", "curated"),
            new("deepseek/deepseek-chat-v3-0324", "DeepSeek: V3", "curated"),
            new("meta-llama/llama-3.3-70b-instruct", "Meta: Llama 3.3 70B Instruct", "curated"),
        ],
        _ =>
        [
            new("llama3.2", "Llama 3.2 (Ollama)", "curated"),
            new("qwen2.5-coder:14b", "Qwen 2.5 Coder 14B", "curated"),
            new("deepseek-r1:14b", "DeepSeek R1 14B", "curated"),
            new("mistral", "Mistral", "curated"),
        ]
    };

    private static string DefaultModelFor(string provider) => provider switch
    {
        "anthropic" => "claude-sonnet-4-5",
        "gemini" => "gemini-2.5-flash",
        "openrouter" => "anthropic/claude-sonnet-4",
        "ollama" => "llama3.2",
        _ => "gpt-4.1-mini"
    };

    // Only apply cloud environment variable keys to their official first-party origins
    private static string? FallbackEnvApiKeyForOfficialOrigin(string provider, string? resolvedOrigin) => provider switch
    {
        "openai" when string.Equals(resolvedOrigin, "https://api.openai.com", StringComparison.OrdinalIgnoreCase)
            => Environment.GetEnvironmentVariable("OPENAI_API_KEY"),
        "anthropic" when string.Equals(resolvedOrigin, "https://api.anthropic.com", StringComparison.OrdinalIgnoreCase)
            => Environment.GetEnvironmentVariable("ANTHROPIC_API_KEY"),
        "gemini" when string.Equals(resolvedOrigin, "https://generativelanguage.googleapis.com", StringComparison.OrdinalIgnoreCase)
            => Environment.GetEnvironmentVariable("GEMINI_API_KEY"),
        "openrouter" when string.Equals(resolvedOrigin, "https://openrouter.ai", StringComparison.OrdinalIgnoreCase)
            => Environment.GetEnvironmentVariable("OPENROUTER_API_KEY"),
        _ => null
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
