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
}
