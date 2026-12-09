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
    public async Task ListModelsAsync_SupportsOpenRouterLiveFetchAndCuratedFallbacks()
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

        // Curated fallback for OpenAI when no API key is configured
        var openAi = await ai.ListModelsAsync(new AiModelsRequest("openai"), CancellationToken.None);
        Assert.Equal("openai", openAi.Provider);
        Assert.Equal("curated", openAi.Source);
        Assert.NotEmpty(openAi.Models);

        // Legacy "ollama" normalizes to "custom"
        var legacyOllama = await ai.ListModelsAsync(new AiModelsRequest("ollama"), CancellationToken.None);
        Assert.Equal("custom", legacyOllama.Provider);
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
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (request.RequestUri!.AbsoluteUri.Contains("/chat/completions", StringComparison.OrdinalIgnoreCase))
            {
                var json = """
                    {
                      "choices": [
                        { "message": { "role": "assistant", "content": "Hi! Ready to help." } }
                      ]
                    }
                    """;
                return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.OK)
                {
                    Content = new StringContent(json, System.Text.Encoding.UTF8, "application/json")
                });
            }

            return Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.BadRequest)
            {
                Content = new StringContent("""{"error":{"message":"Unexpected endpoint"}}""", System.Text.Encoding.UTF8, "application/json")
            });
        }
    }

    private sealed class FakeChatTestHttpClientFactory : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(new FakeChatTestHttpHandler());
    }

    [Fact]
    public async Task TestConnectionAsync_SendsHiAndReturnsReplyPreviewOrValidatesKey()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata-aitest"));
        var projects = new ProjectService(appDb);
        using var tunnels = new SshTunnelManager(appDb);
        var registry = new ProviderRegistry([new SqliteProvider()]);
        var queryExec = new QueryExecutionService(projects, appDb, registry, tunnels, new GridEditEngine());
        var ai = new AiAssistantService(appDb, projects, queryExec, new FakeChatTestHttpClientFactory());

        // Missing API key for OpenAI fails cleanly
        var missingKey = await ai.TestConnectionAsync(
            new AiTestRequest("openai", "https://api.openai.com/v1", "gpt-4.1-mini", null),
            CancellationToken.None);
        Assert.False(missingKey.Success);
        Assert.Contains("API key", missingKey.Message, StringComparison.OrdinalIgnoreCase);

        // Valid API key sends "Hi" and extracts reply preview
        var ok = await ai.TestConnectionAsync(
            new AiTestRequest("openai", "https://api.openai.com/v1", "gpt-4.1-mini", "sk-test-123"),
            CancellationToken.None);
        Assert.True(ok.Success);
        Assert.Equal("Hi! Ready to help.", ok.ReplyPreview);
    }
}
