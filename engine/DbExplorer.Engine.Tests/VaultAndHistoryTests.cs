using System.Security.Cryptography;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Services;

namespace DbExplorer.Engine.Tests;

public sealed class VaultAndHistoryTests : IDisposable
{
    private readonly string _tempDir;

    public VaultAndHistoryTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"dbexp-vault-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        try { if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, true); } catch { }
    }

    [Fact]
    public void VaultService_RoundTripsAndDetectsTampering()
    {
        var rawKey = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
        var vault = new VaultService(rawKey);

        var (nonce, cipher) = vault.Encrypt("super-secret-password");
        Assert.Equal("super-secret-password", vault.Decrypt(nonce, cipher));

        // Flip one byte in ciphertext -> AES-GCM authentication tag must fail
        cipher[0] ^= 0xFF;
        Assert.ThrowsAny<CryptographicException>(() => vault.Decrypt(nonce, cipher));
    }

    [Fact]
    public void AppDatabase_AiSettingsVaultAndHistoryPrunePreserveCheckpoints()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata"));

        // AI settings encrypt, bind origin, and clear API key on endpoint change
        var saved = appDb.SaveAiSettings(new UpdateAiSettingsRequest("anthropic", "https://api.anthropic.com/v1", "claude-sonnet-4-20250514", "sk-secret"));
        Assert.True(saved.HasApiKey);
        var (pub, decrypted) = appDb.GetAiSettingsWithKey();
        Assert.Equal("anthropic", pub.Provider);
        Assert.Equal("sk-secret", decrypted);
        Assert.Equal("https://api.anthropic.com", pub.BoundOrigin);

        // Legacy "ollama" -> "custom" at the same origin preserves the stored API key
        var ollamaSaved = appDb.SaveAiSettings(new UpdateAiSettingsRequest("ollama", "http://localhost:11434/v1", "llama3.2", "sk-local-proxy"));
        Assert.True(ollamaSaved.HasApiKey);
        Assert.Equal("custom", ollamaSaved.Provider);
        var migrated = appDb.SaveAiSettings(new UpdateAiSettingsRequest("custom", "http://localhost:11434/v1", "llama3.2"));
        Assert.True(migrated.HasApiKey);
        Assert.Equal("sk-local-proxy", appDb.GetAiSettingsWithKey().DecryptedApiKey);

        // Changing endpoint origin without supplying a new key MUST clear the old credential
        var switched = appDb.SaveAiSettings(new UpdateAiSettingsRequest("custom", "http://127.0.0.1:1234/v1", "llama3"));
        Assert.False(switched.HasApiKey);
        Assert.Null(appDb.GetAiSettingsWithKey().DecryptedApiKey);

        // Re-save and explicitly clear
        appDb.SaveAiSettings(new UpdateAiSettingsRequest("openai", null, "gpt-4o-mini", "sk-openai"));
        var cleared = appDb.SaveAiSettings(new UpdateAiSettingsRequest("openai", null, "gpt-4o-mini", ClearApiKey: true));
        Assert.False(cleared.HasApiKey);
        Assert.Null(appDb.GetAiSettingsWithKey().DecryptedApiKey);

        // File history pruning keeps checkpoints + latest N auto-snapshots
        appDb.RecordFileSnapshot("p1", "f1", "SELECT 1;", "save");
        appDb.RecordFileSnapshot("p1", "f1", "SELECT 2;", "checkpoint", "Baseline");
        appDb.RecordFileSnapshot("p1", "f1", "SELECT 3;", "save");
        appDb.RecordFileSnapshot("p1", "f1", "SELECT 4;", "save");
        appDb.RecordFileSnapshot("p1", "f1", "SELECT 5;", "save");

        var pruned = appDb.PruneFileHistory("p1", "f1", keepAutoSnapshots: 2);
        Assert.Equal(2, pruned.DeletedCount);
        Assert.Equal(3, pruned.RemainingCount);

        var remaining = appDb.ListFileHistory("p1", "f1");
        Assert.Contains(remaining, h => h.Trigger == "checkpoint" && h.Label == "Baseline");
    }

    [Fact]
    public void ProjectService_BlocksDeletingInUseSshProfile()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata"));
        var projects = new ProjectService(appDb);
        var proj = projects.CreateProject(new CreateProjectRequest("Sec", Path.Combine(_tempDir, "proj")));

        var ssh = projects.UpsertSshProfile(proj.Id, new UpsertSshProfileRequest(
            new SshProfile { Id = "", Name = "Bastion", Host = "10.0.0.1", Port = 22, Username = "ops" }, "pw"));
        var conn = projects.UpsertConnection(proj.Id, new UpsertConnectionRequest(
            new ConnectionConfig { Id = "", Name = "ProdPG", Kind = DatabaseKind.Postgres, Host = "localhost", SshProfileId = ssh.Id }, "dbpw"));

        var ex = Assert.Throws<InvalidOperationException>(() => projects.DeleteSshProfile(proj.Id, ssh.Id));
        Assert.Contains("ProdPG", ex.Message);

        // Deleting connection first unblocks SSH profile deletion
        projects.DeleteConnection(proj.Id, conn.Id);
        projects.DeleteSshProfile(proj.Id, ssh.Id);
        Assert.Empty(projects.GetProject(proj.Id).SshProfiles);
    }

    [Fact]
    public void ProjectService_RevertCapturesUnsavedLiveBufferInPreRevertSnapshot()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata"));
        var projects = new ProjectService(appDb);
        var proj = projects.CreateProject(new CreateProjectRequest("Hist", Path.Combine(_tempDir, "proj")));

        var created = projects.CreateSqlFile(proj.Id, new CreateSqlFileRequest("Report", InitialContent: "SELECT 1;"));
        var fileId = created.File.Id;
        projects.UpdateSqlFile(proj.Id, fileId, new UpdateSqlFileRequest("SELECT 2;"));

        var historyBefore = appDb.ListFileHistory(proj.Id, fileId);
        var initialId = historyBefore[^1].Id;

        var reverted = projects.RevertSqlFile(proj.Id, fileId, initialId, "-- UNSAVED LIVE EDIT");
        Assert.Equal("SELECT 1;", reverted.Content);

        var historyAfter = appDb.ListFileHistory(proj.Id, fileId);
        var preRevert = historyAfter.FirstOrDefault(h => h.Trigger == "pre_revert");
        Assert.NotNull(preRevert);
        Assert.Equal("-- UNSAVED LIVE EDIT", appDb.GetFileHistoryDetail(preRevert!.Id)?.Content);
    }

    [Fact]
    public void ProjectService_InspectAndSaveExternalSqlFilesDistinguishesProjectBoundaries()
    {
        var vault = new VaultService(null);
        var appDb = new AppDatabase(vault, Path.Combine(_tempDir, "appdata-ext"));
        var projects = new ProjectService(appDb);
        var projRoot = Path.Combine(_tempDir, "proj");
        var siblingRoot = Path.Combine(_tempDir, "proj2");
        Directory.CreateDirectory(siblingRoot);

        var proj = projects.CreateProject(new CreateProjectRequest("Ext", projRoot));
        var tracked = projects.CreateSqlFile(proj.Id, new CreateSqlFileRequest("Tracked", InitialContent: "SELECT 1;"));
        var trackedFullPath = Path.Combine(projRoot, tracked.File.RelativePath.Replace('/', Path.DirectorySeparatorChar));

        // 1. Tracked file inside project -> IsInProject = true, ExistingFileId populated
        var insTracked = projects.InspectExternalSqlFile(proj.Id, trackedFullPath);
        Assert.True(insTracked.IsInProject);
        Assert.Equal(tracked.File.Id, insTracked.ExistingFileId);

        // 2. Untracked file inside project -> IsInProject = true, can be registered without copying
        var untrackedPath = Path.Combine(projRoot, "queries", "adhoc.sql");
        File.WriteAllText(untrackedPath, "SELECT 2;");
        var insUntracked = projects.InspectExternalSqlFile(proj.Id, untrackedPath);
        Assert.True(insUntracked.IsInProject);
        Assert.Null(insUntracked.ExistingFileId);
        var registered = projects.RegisterExistingProjectFile(proj.Id, untrackedPath);
        Assert.Equal("adhoc", registered.File.DisplayName);

        // 3. Sibling prefix folder ("proj2") must NOT falsely match "proj" -> IsInProject = false
        var externalPath = Path.Combine(siblingRoot, "outside.sql");
        File.WriteAllText(externalPath, "SELECT 3;");
        var insExternal = projects.InspectExternalSqlFile(proj.Id, externalPath);
        Assert.False(insExternal.IsInProject);
        Assert.Null(insExternal.ExistingFileId);
        Assert.Equal("SELECT 3;", insExternal.Content);

        // 4. SaveExternalSqlFile updates disk content directly
        projects.SaveExternalSqlFile(externalPath, "SELECT 99;");
        Assert.Equal("SELECT 99;", File.ReadAllText(externalPath));

        // 5. Reject non-SQL files and internal .dbproj metadata files (even .sql inside .dbproj)
        var manifestPath = Path.Combine(projRoot, ".dbproj", "project.json");
        Assert.Throws<InvalidOperationException>(() => projects.InspectExternalSqlFile(proj.Id, manifestPath));
        Assert.Throws<InvalidOperationException>(() => projects.RegisterExistingProjectFile(proj.Id, manifestPath));
        Assert.Throws<InvalidOperationException>(() => projects.SaveExternalSqlFile(manifestPath, "{}"));

        var hiddenSql = Path.Combine(projRoot, ".dbproj", "internal.sql");
        File.WriteAllText(hiddenSql, "SELECT 0;");
        Assert.Throws<InvalidOperationException>(() => projects.InspectExternalSqlFile(proj.Id, hiddenSql));
        Assert.Throws<InvalidOperationException>(() => projects.RegisterExistingProjectFile(proj.Id, hiddenSql));
        Assert.Throws<InvalidOperationException>(() => projects.SaveExternalSqlFile(hiddenSql, "SELECT 1;"));
    }

    [Fact]
    public void DuplicateConnection_ClonesConfigAndSecretIndependentlyWithUniqueNames()
    {
        var vault = new VaultService(null);
        var db = new AppDatabase(vault, Path.Combine(_tempDir, "appdata"));
        var projects = new ProjectService(db);

        var projRoot = Path.Combine(_tempDir, "dup-proj");
        var proj = projects.CreateProject(new CreateProjectRequest("Duplicate Conn Test", projRoot, SeedSample: false));

        var source = projects.UpsertConnection(proj.Id, new UpsertConnectionRequest(
            new ConnectionConfig
            {
                Id = "",
                Name = "Kardevsql01",
                Kind = DatabaseKind.SqlServer,
                Environment = ConnectionEnvironment.Development,
                ReadOnly = true,
                Host = "kardevsql01",
                Port = 1433,
                Database = "InvoiceReview_Test",
                Username = "sa",
                SqlServerAuthMode = SqlServerAuthMode.SqlLogin,
                VisibleDatabases = ["InvoiceReview_Test", "Altiumtest"]
            },
            Password: "super-secret-password"
        ));

        var copy1 = projects.DuplicateConnection(proj.Id, source.Id);
        Assert.NotEqual(source.Id, copy1.Id);
        Assert.Equal("Kardevsql01 (Copy)", copy1.Name);
        Assert.Equal(source.Host, copy1.Host);
        Assert.Equal(source.Database, copy1.Database);
        Assert.Equal(source.Environment, copy1.Environment);
        Assert.Equal(source.ReadOnly, copy1.ReadOnly);
        Assert.Equal(source.VisibleDatabases, copy1.VisibleDatabases);
        Assert.NotNull(copy1.SecretRef);
        Assert.NotEqual(source.SecretRef, copy1.SecretRef);
        Assert.Equal("super-secret-password", db.GetSecret(copy1.SecretRef));

        // Duplicating again (either source or copy1) produces "(Copy 2)" instead of "(Copy) (Copy)"
        var copy2 = projects.DuplicateConnection(proj.Id, copy1.Id);
        Assert.Equal("Kardevsql01 (Copy 2)", copy2.Name);
        Assert.NotEqual(copy1.SecretRef, copy2.SecretRef);
        Assert.Equal("super-secret-password", db.GetSecret(copy2.SecretRef));

        // Deleting original must NOT delete the duplicated connection's secret
        projects.DeleteConnection(proj.Id, source.Id);
        Assert.Null(db.GetSecret(source.SecretRef));
        Assert.Equal("super-secret-password", db.GetSecret(copy1.SecretRef));
        Assert.Equal("super-secret-password", db.GetSecret(copy2.SecretRef));
    }

    [Fact]
    public async Task DuplicateConnection_ConcurrentManifestWritesPersistAllDuplicates()
    {
        var vault = new VaultService(null);
        var db = new AppDatabase(vault, Path.Combine(_tempDir, "appdata-concurrent"));
        var projects = new ProjectService(db);

        var projRoot = Path.Combine(_tempDir, "dup-concurrent-proj");
        var proj = projects.CreateProject(new CreateProjectRequest("Concurrent Dup Test", projRoot, SeedSample: false));
        var source = projects.UpsertConnection(proj.Id, new UpsertConnectionRequest(
            new ConnectionConfig
            {
                Id = "",
                Name = "Primary",
                Kind = DatabaseKind.Postgres,
                Host = "db.internal",
                Database = "app"
            },
            Password: "pw"
        ));

        const int parallelDuplicates = 8;
        var tasks = Enumerable.Range(0, parallelDuplicates)
            .Select(_ => Task.Run(() => projects.DuplicateConnection(proj.Id, source.Id)))
            .ToArray();

        var created = await Task.WhenAll(tasks);
        var reloaded = projects.GetProject(proj.Id);

        Assert.Equal(parallelDuplicates + 1, reloaded.Connections.Count);
        var reloadedIds = reloaded.Connections.Select(c => c.Id).ToHashSet();
        foreach (var dup in created)
        {
            Assert.Contains(dup.Id, reloadedIds);
            Assert.Equal("pw", db.GetSecret(dup.SecretRef));
        }
        Assert.Equal(reloaded.Connections.Count, reloaded.Connections.Select(c => c.Name).Distinct(StringComparer.OrdinalIgnoreCase).Count());
    }
}
