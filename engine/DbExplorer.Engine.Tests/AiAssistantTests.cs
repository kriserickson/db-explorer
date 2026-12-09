using DbExplorer.Engine.Models;
using DbExplorer.Engine.Providers;
using DbExplorer.Engine.Services;

namespace DbExplorer.Engine.Tests;

public sealed class AiAssistantTests : IDisposable
{
    private sealed class StubHttpClientFactory : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new();
    }

    private readonly string _tempDir;

    public AiAssistantTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"dbexp-ai-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        try { if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, true); } catch { }
    }

    [Fact]
    public async Task ChatAsync_Tier3SamplingRequiresApprovalAndEnforcesOneUseCap()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        var registry = new ProviderRegistry([new SqliteProvider()]);
        var queryExec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine());
        var ai = new AiAssistantService(appDb, projects, queryExec, new StubHttpClientFactory());

        var proj = projects.CreateProject(new CreateProjectRequest("Sample", Path.Combine(_tempDir, "proj"), SeedSample: true));
        var conn = proj.Connections[0];
        await queryExec.GetSchemaAsync(proj.Id, conn.Id, forceRefresh: true, CancellationToken.None);

        var chatRes = await ai.ChatAsync(new AiChatRequest(
            proj.Id,
            conn.Id,
            "SELECT * FROM customers;",
            null,
            AiExposureMode.ReadOnlySampling,
            [new AiChatMessage("user", "Show me sample rows from customers")],
            ProviderSettings: new AiProviderSettings("openai", null, "gpt-4o-mini", null)
        ), CancellationToken.None);

        Assert.True(chatRes.UsedLocalFallback);
        Assert.NotNull(chatRes.PendingApproval);

        // Approve once -> succeeds and caps to <= 5 rows
        var approved = await ai.ResolveSamplingApprovalAsync(chatRes.PendingApproval!.ApprovalId, true, CancellationToken.None);
        Assert.True(approved.Approved);
        Assert.Null(approved.Error);
        Assert.NotNull(approved.Rows);
        Assert.InRange(approved.Rows!.Count, 1, 5);

        // Replay attempt -> rejected
        var replay = await ai.ResolveSamplingApprovalAsync(chatRes.PendingApproval!.ApprovalId, true, CancellationToken.None);
        Assert.False(replay.Approved);
        Assert.NotNull(replay.Error);
    }

    [Fact]
    public async Task ResolveSamplingApproval_InvalidatesWhenConnectionTargetChanges()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        var registry = new ProviderRegistry([new SqliteProvider(), new SqlServerProvider()]);
        var queryExec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine());
        var ai = new AiAssistantService(appDb, projects, queryExec, new StubHttpClientFactory());

        var proj = projects.CreateProject(new CreateProjectRequest("Sample", Path.Combine(_tempDir, "proj"), SeedSample: true));
        var conn = proj.Connections[0];
        await queryExec.GetSchemaAsync(proj.Id, conn.Id, forceRefresh: true, CancellationToken.None);

        var chatRes = await ai.ChatAsync(new AiChatRequest(
            proj.Id,
            conn.Id,
            "SELECT * FROM customers;",
            null,
            AiExposureMode.ReadOnlySampling,
            [new AiChatMessage("user", "Show me sample rows from customers")],
            ProviderSettings: new AiProviderSettings("openai", null, "gpt-4o-mini", null)
        ), CancellationToken.None);

        Assert.NotNull(chatRes.PendingApproval);

        // Repoint connection to a second SQLite file -> pending approval must be invalidated
        var secondPath = Path.Combine(_tempDir, "other.sqlite");
        File.Copy(conn.FilePath!, secondPath);
        projects.UpsertConnection(proj.Id, new UpsertConnectionRequest(conn with { FilePath = secondPath }, null));

        var resolved = await ai.ResolveSamplingApprovalAsync(chatRes.PendingApproval!.ApprovalId, true, CancellationToken.None);
        Assert.False(resolved.Approved);
        Assert.Contains("target changed", resolved.Error ?? string.Empty, StringComparison.OrdinalIgnoreCase);

        // SqlServer does not support DB-enforced read-only sampling
        Assert.False(queryExec.SupportsDatabaseEnforcedReadOnly(DatabaseKind.SqlServer));
        Assert.True(queryExec.SupportsDatabaseEnforcedReadOnly(DatabaseKind.Sqlite));
    }

    private sealed class FakeModelsHttpHandler : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var json = """
                {
                  "data": [
                    { "id": "anthropic/claude-sonnet-4", "name": "Anthropic: Claude Sonnet 4", "created": 1750000000 },
                    { "id": "openai/gpt-4.1", "name": "OpenAI: GPT-4.1", "created": 1749000000 }
                  ]
                }
                """;
            return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.OK)
            {
                Content = new StringContent(json, System.Text.Encoding.UTF8, "application/json")
            });
        }
    }

    private sealed class FakeModelsHttpClientFactory : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(new FakeModelsHttpHandler());
    }

    [Fact]
    public async Task ListModelsAsync_ReturnsLiveModelsAndNoDefaultCuratedFallback()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata-models"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        var registry = new ProviderRegistry([new SqliteProvider()]);
        var queryExec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine());
        var ai = new AiAssistantService(appDb, projects, queryExec, new FakeModelsHttpClientFactory());

        // Live fetch from OpenRouter (no key required)
        var openRouter = await ai.ListModelsAsync(new AiModelsRequest("openrouter"), CancellationToken.None);
        Assert.Equal("openrouter", openRouter.Provider);
        Assert.Equal("live", openRouter.Source);
        Assert.Contains(openRouter.Models, m => m.Id == "anthropic/claude-sonnet-4");
        Assert.Contains(openRouter.Models, m => m.Id == "openai/gpt-4.1");

        // No API key for OpenAI -> returns empty list (forces user to enter key & refresh; never shows fake defaults)
        var openAi = await ai.ListModelsAsync(new AiModelsRequest("openai"), CancellationToken.None);
        Assert.Equal("openai", openAi.Provider);
        Assert.Equal("none", openAi.Source);
        Assert.Empty(openAi.Models);
        Assert.Contains("Refresh", openAi.Warning ?? string.Empty, StringComparison.OrdinalIgnoreCase);

        // Legacy "ollama" normalizes to "custom" and loads live models from the endpoint
        var legacyOllama = await ai.ListModelsAsync(new AiModelsRequest("ollama"), CancellationToken.None);
        Assert.Equal("custom", legacyOllama.Provider);
        Assert.Equal("live", legacyOllama.Source);
        Assert.NotEmpty(legacyOllama.Models);
    }

    [Fact]
    public async Task TestAdHocConnectionAsync_TestsWithoutSavingConnection()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata-adhoc"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        var registry = new ProviderRegistry([new SqliteProvider()]);
        var queryExec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine());

        var proj = projects.CreateProject(new CreateProjectRequest("AdHoc", Path.Combine(_tempDir, "proj-adhoc"), SeedSample: true));
        var sampleDb = proj.Connections[0].FilePath!;
        var initialCount = projects.GetProject(proj.Id).Connections.Count;

        var testRes = await queryExec.TestAdHocConnectionAsync(
            proj.Id,
            new UpsertConnectionRequest(
                new ConnectionConfig { Id = "", Name = "Unsaved SQLite", Kind = DatabaseKind.Sqlite, FilePath = sampleDb },
                null),
            CancellationToken.None);

        Assert.True(testRes.Success);
        // Must NOT persist into project.json
        Assert.Equal(initialCount, projects.GetProject(proj.Id).Connections.Count);

        // Missing SQLite file must fail AND must NOT create an empty file on disk
        var missingPath = Path.Combine(_tempDir, "does-not-exist.sqlite");
        var missingRes = await queryExec.TestAdHocConnectionAsync(
            proj.Id,
            new UpsertConnectionRequest(
                new ConnectionConfig { Id = "", Name = "Typo SQLite", Kind = DatabaseKind.Sqlite, FilePath = missingPath },
                null),
            CancellationToken.None);
        Assert.False(missingRes.Success);
        Assert.False(File.Exists(missingPath));
    }

    private sealed class FakeChatTestHttpHandler : HttpMessageHandler
    {
        public List<string> CapturedBodies { get; } = [];
        public string? ForcedStreamMode { get; set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content is not null
                ? await request.Content.ReadAsStringAsync(cancellationToken)
                : string.Empty;
            CapturedBodies.Add(body);

            if (request.RequestUri!.AbsoluteUri.Contains("/responses", StringComparison.OrdinalIgnoreCase))
            {
                if (body.Contains("\"stream\":true", StringComparison.Ordinal))
                {
                    if (ForcedStreamMode == "truncated")
                    {
                        var truncatedSse = """
                            event: response.output_item.added
                            data: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_1","type":"function_call","call_id":"call_partial","name":"list_tables","arguments":""}}

                            event: response.function_call_arguments.delta
                            data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\"search\":\"cust"}

                            """;
                        return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
                        {
                            Content = new StringContent(truncatedSse, System.Text.Encoding.UTF8, "text/event-stream")
                        };
                    }

                    if (ForcedStreamMode == "incomplete")
                    {
                        var incompleteSse = """
                            event: response.output_item.done
                            data: {"type":"response.output_item.done","output_index":0,"item":{"id":"fc_1","type":"function_call","call_id":"call_inc","name":"list_tables","arguments":"{}"}}

                            event: response.incomplete
                            data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}

                            """;
                        return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
                        {
                            Content = new StringContent(incompleteSse, System.Text.Encoding.UTF8, "text/event-stream")
                        };
                    }

                    if (!body.Contains("function_call_output", StringComparison.Ordinal))
                    {
                        var sse1 = """
                            event: response.output_item.done
                            data: {"type":"response.output_item.done","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[],"encrypted_content":"enc_reasoning_blob"}}

                            event: response.output_item.done
                            data: {"type":"response.output_item.done","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_1","name":"list_tables","arguments":"{}"}}

                            event: response.completed
                            data: {"type":"response.completed","response":{"status":"completed"}}

                            data: [DONE]

                            """;
                        return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
                        {
                            Content = new StringContent(sse1, System.Text.Encoding.UTF8, "text/event-stream")
                        };
                    }

                    var sse2 = """
                        event: response.output_text.delta
                        data: {"type":"response.output_text.delta","delta":"Here is your query:\n```sql\nSELECT 1;\n```"}

                        event: response.completed
                        data: {"type":"response.completed","response":{"status":"completed"}}

                        data: [DONE]

                        """;
                    return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
                    {
                        Content = new StringContent(sse2, System.Text.Encoding.UTF8, "text/event-stream")
                    };
                }

                var respJson = """
                    {
                      "output": [
                        {
                          "type": "message",
                          "content": [
                            { "type": "output_text", "text": "Hi! Ready to help." }
                          ]
                        }
                      ]
                    }
                    """;
                return new HttpResponseMessage(System.Net.HttpStatusCode.OK)
                {
                    Content = new StringContent(respJson, System.Text.Encoding.UTF8, "application/json")
                };
            }

            return new HttpResponseMessage(System.Net.HttpStatusCode.BadRequest)
            {
                Content = new StringContent("""{"error":{"message":"Unexpected endpoint"}}""", System.Text.Encoding.UTF8, "application/json")
            };
        }
    }

    private sealed class FakeChatTestHttpClientFactory(FakeChatTestHttpHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    [Fact]
    public async Task UnreadableSavedKey_CanBeTestedAndReplaced()
    {
        var original = new AppDatabase(new VaultService(null), _tempDir);
        var settings = new UpdateAiSettingsRequest("openai", "https://provider.example/v1", "test-model", "original");
        original.SaveAiSettings(settings);

        var otherKey = Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
        var db = new AppDatabase(new VaultService(otherKey), _tempDir);
        var stored = db.GetAiSettingsWithKey();
        Assert.True(stored.Public.ApiKeyUnreadable);
        Assert.Equal(settings.Model, stored.Public.Model);
        Assert.Null(stored.DecryptedApiKey);
        Assert.Equal("original", original.GetAiSettingsWithKey().DecryptedApiKey);

        var projects = new ProjectService(db);
        using var tunnels = new SshTunnelManager(db);
        var exec = new QueryExecutionService(projects, db, new ProviderRegistry([new SqliteProvider()]), tunnels, new GridEditEngine());
        using var handler = new FakeChatTestHttpHandler();
        var ai = new AiAssistantService(db, projects, exec, new FakeChatTestHttpClientFactory(handler));
        var request = new AiTestRequest(settings.Provider, settings.BaseUrl, settings.Model);
        var chat = new AiChatRequest("test", null, null, null, AiExposureMode.SchemaOnly, [new AiChatMessage("user", "Write a query")]);
        var chatError = await Assert.ThrowsAsync<UnreadableCredentialException>(() => ai.ChatAsync(chat, CancellationToken.None));
        Assert.Equal(CredentialKind.AiApiKey, chatError.Kind);
        Assert.Contains("Save AI Settings", chatError.Message);
        var models = await ai.ListModelsAsync(new AiModelsRequest(settings.Provider, settings.BaseUrl), CancellationToken.None);
        Assert.Empty(models.Models);
        Assert.Contains("re-enter", models.Warning);
        var failure = await ai.TestConnectionAsync(request, CancellationToken.None);
        Assert.False(failure.Success);
        Assert.Contains("re-enter", failure.Message);
        Assert.Empty(handler.CapturedBodies);

        // Saving other fields without replacing the unreadable key must not crash and keeps ApiKeyUnreadable true
        var unchangedKey = db.SaveAiSettings(new UpdateAiSettingsRequest(settings.Provider, settings.BaseUrl, "updated-model"));
        Assert.True(unchangedKey.HasApiKey);
        Assert.True(unchangedKey.ApiKeyUnreadable);
        Assert.Equal("updated-model", unchangedKey.Model);

        Assert.True((await ai.TestConnectionAsync(request with { ApiKey = "replacement" }, CancellationToken.None)).Success);
        var saved = db.SaveAiSettings(settings with { ApiKey = "replacement" });
        Assert.False(saved.ApiKeyUnreadable);
        Assert.Equal("replacement", db.GetAiSettingsWithKey().DecryptedApiKey);
        Assert.True((await ai.TestConnectionAsync(request, CancellationToken.None)).Success);
        Assert.Equal("SELECT 1;", (await ai.ChatAsync(chat, CancellationToken.None)).SuggestedSql);
    }

    [Fact]
    public void UnreadableSavedKey_CanBeClearedForKeylessEndpoint()
    {
        var original = new AppDatabase(new VaultService(null), _tempDir);
        var settings = new UpdateAiSettingsRequest("custom", "http://localhost:11434/v1", "llama3.2", "original");
        original.SaveAiSettings(settings);

        var otherKey = Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
        var db = new AppDatabase(new VaultService(otherKey), _tempDir);
        Assert.True(db.GetAiSettingsWithKey().Public.ApiKeyUnreadable);

        var cleared = db.SaveAiSettings(new UpdateAiSettingsRequest(settings.Provider, settings.BaseUrl, settings.Model, ClearApiKey: true));
        Assert.False(cleared.HasApiKey);
        Assert.False(cleared.ApiKeyUnreadable);
        Assert.Null(db.GetAiSettingsWithKey().DecryptedApiKey);
    }

    [Fact]
    public async Task TestConnectionAndChatAsync_UsesOpenAiResponsesApiWithStatelessReasoningReplay()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata-aitest"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        var registry = new ProviderRegistry([new SqliteProvider()]);
        var queryExec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine());
        using var handler = new FakeChatTestHttpHandler();
        var ai = new AiAssistantService(appDb, projects, queryExec, new FakeChatTestHttpClientFactory(handler));

        // Save an OpenAI model in settings, then verify blank/null test requests DO NOT test the saved model
        appDb.SaveAiSettings(new UpdateAiSettingsRequest("openai", "https://api.openai.com/v1", "gpt-6-luna", "sk-saved"));

        var missingModelBlank = await ai.TestConnectionAsync(
            new AiTestRequest("openai", "https://api.openai.com/v1", "", "sk-test-123"),
            CancellationToken.None);
        Assert.False(missingModelBlank.Success);
        Assert.Contains("model", missingModelBlank.Message, StringComparison.OrdinalIgnoreCase);

        var missingModelNull = await ai.TestConnectionAsync(
            new AiTestRequest("openai", "https://api.openai.com/v1", null, "sk-test-123"),
            CancellationToken.None);
        Assert.False(missingModelNull.Success);
        Assert.Contains("model", missingModelNull.Message, StringComparison.OrdinalIgnoreCase);

        // Missing API key on a different endpoint origin fails cleanly
        var missingKey = await ai.TestConnectionAsync(
            new AiTestRequest("openai", "https://proxy.example.com/v1", "gpt-6-luna", null),
            CancellationToken.None);
        Assert.False(missingKey.Success);
        Assert.Contains("API key", missingKey.Message, StringComparison.OrdinalIgnoreCase);

        // Valid OpenAI request uses /v1/responses with store=false and extracts reply preview
        var ok = await ai.TestConnectionAsync(
            new AiTestRequest("openai", "https://api.openai.com/v1", "gpt-6-luna", "sk-test-123"),
            CancellationToken.None);
        Assert.True(ok.Success);
        Assert.Equal("Hi! Ready to help.", ok.ReplyPreview);
        Assert.Contains("\"store\":false", handler.CapturedBodies[^1]);

        // Chat with OpenAI reasoning model + function tools executes via /v1/responses,
        // sends store=false + reasoning.encrypted_content, and replays reasoning before function_call + output
        handler.CapturedBodies.Clear();
        var proj = projects.CreateProject(new CreateProjectRequest("RespApi", Path.Combine(_tempDir, "proj-resp"), SeedSample: true));
        var conn = proj.Connections[0];
        await queryExec.GetSchemaAsync(proj.Id, conn.Id, forceRefresh: true, CancellationToken.None);

        var chatRes = await ai.ChatAsync(new AiChatRequest(
            proj.Id,
            conn.Id,
            "",
            null,
            AiExposureMode.SchemaOnly,
            [new AiChatMessage("user", "List my tables")],
            ProviderSettings: new AiProviderSettings("openai", "https://api.openai.com/v1", "gpt-6-luna", "sk-test-123")
        ), CancellationToken.None);

        Assert.False(chatRes.UsedLocalFallback);
        Assert.NotNull(chatRes.ToolTraces);
        Assert.Contains(chatRes.ToolTraces!, t => t.ToolName == "list_tables");
        Assert.Equal("SELECT 1;", chatRes.SuggestedSql);
        Assert.Equal(2, handler.CapturedBodies.Count);

        // Verify store=false on every round and ordered reasoning replay before function_call + function_call_output
        Assert.All(handler.CapturedBodies, body => Assert.Contains("\"store\":false", body));
        Assert.Contains("reasoning.encrypted_content", handler.CapturedBodies[0]);

        var round2Body = handler.CapturedBodies[1];
        var reasoningIdx = round2Body.IndexOf("\"type\":\"reasoning\"", StringComparison.Ordinal);
        var encIdx = round2Body.IndexOf("enc_reasoning_blob", StringComparison.Ordinal);
        var fnCallIdx = round2Body.IndexOf("\"type\":\"function_call\"", StringComparison.Ordinal);
        var fnOutIdx = round2Body.IndexOf("\"type\":\"function_call_output\"", StringComparison.Ordinal);
        Assert.True(reasoningIdx > 0 && encIdx > reasoningIdx && fnCallIdx > encIdx && fnOutIdx > fnCallIdx);

        // Interrupted/truncated stream must NOT execute partial function calls
        handler.ForcedStreamMode = "truncated";
        var truncatedRes = await ai.ChatAsync(new AiChatRequest(
            proj.Id,
            conn.Id,
            "",
            null,
            AiExposureMode.SchemaOnly,
            [new AiChatMessage("user", "List tables")],
            ProviderSettings: new AiProviderSettings("openai", "https://api.openai.com/v1", "gpt-6-luna", "sk-test-123")
        ), CancellationToken.None);
        Assert.Null(truncatedRes.ToolTraces);
        Assert.Contains("interrupted", truncatedRes.Reply, StringComparison.OrdinalIgnoreCase);

        // response.incomplete must NOT execute pending tool calls
        handler.ForcedStreamMode = "incomplete";
        var incompleteRes = await ai.ChatAsync(new AiChatRequest(
            proj.Id,
            conn.Id,
            "",
            null,
            AiExposureMode.SchemaOnly,
            [new AiChatMessage("user", "List tables")],
            ProviderSettings: new AiProviderSettings("openai", "https://api.openai.com/v1", "gpt-6-luna", "sk-test-123")
        ), CancellationToken.None);
        Assert.Null(incompleteRes.ToolTraces);
        Assert.Contains("incomplete", incompleteRes.Reply, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("max_output_tokens", incompleteRes.Reply, StringComparison.OrdinalIgnoreCase);
    }
}
