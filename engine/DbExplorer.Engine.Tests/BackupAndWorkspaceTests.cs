using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DbExplorer.Engine.Models;
using DbExplorer.Engine.Services;
using Microsoft.Data.Sqlite;

namespace DbExplorer.Engine.Tests;

public sealed class BackupAndWorkspaceTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("dbexp-backups-").FullName;
    private readonly AppDatabase _db;
    private readonly BackupService _backups;
    private readonly ProjectService _projects;
    private string ProjectRoot => Path.Combine(_root, "proj");
    private string Mirror(string projectId) => Path.Combine(_db.DataDirectory, "backups", "projects", BackupService.SafeKey(projectId));
    private string Draft(string projectId, string key) => Path.Combine(Mirror(projectId), "drafts", BackupService.SafeKey(key) + ".sql");

    public BackupAndWorkspaceTests()
    {
        _db = new AppDatabase(new VaultService(null), Path.Combine(_root, "data"));
        _backups = new BackupService(_db.DataDirectory);
        _projects = new ProjectService(_db, _backups);
    }

    private void ExecuteSql(string sql)
    {
        using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(_db.DataDirectory, "dbexplorer.sqlite"), Pooling = false
        }.ToString());
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.ExecuteNonQuery();
    }

    public void Dispose()
    {
        foreach (var file in Directory.EnumerateFiles(_root, "*.sqlite", SearchOption.AllDirectories))
        {
            var builder = new SqliteConnectionStringBuilder { DataSource = file };
            if (file.EndsWith("dbexplorer.sqlite", StringComparison.Ordinal))
            {
                builder.Mode = SqliteOpenMode.ReadWriteCreate;
                builder.Cache = SqliteCacheMode.Shared;
            }
            using var conn = new SqliteConnection(builder.ToString());
            SqliteConnection.ClearPool(conn);
        }
        Directory.Delete(_root, recursive: true);
    }

    [Fact]
    public void PathsRejectRootedTraversalAndSiblingPrefixes()
    {
        var absolute = Path.Combine(ProjectRoot, "unsafe.sql");
        foreach (var path in new[] { null, "", absolute, "../proj2/file.sql", @"a\..\file.sql", "/root.sql", @"\root.sql" })
        {
            Assert.Throws<InvalidOperationException>(() => ProjectService.ResolveSafePath(ProjectRoot, path!));
            Assert.Throws<InvalidOperationException>(() => _backups.MirrorProjectSqlFile("p", path!, "bad"));
        }
        Assert.Equal(Path.Combine(ProjectRoot, "queries", "safe.sql"),
            ProjectService.ResolveSafePath(ProjectRoot, @"queries\safe.sql"));
    }

    [Fact]
    public void PathsRejectDirectoryAndFileLinkEscapes()
    {
        Directory.CreateDirectory(ProjectRoot);
        var sibling = Directory.CreateDirectory(ProjectRoot + "2").FullName;
        var outside = Path.Combine(sibling, "outside.sql");
        File.WriteAllText(outside, "outside");
        try
        {
            Directory.CreateSymbolicLink(Path.Combine(ProjectRoot, "link"), sibling);
            File.CreateSymbolicLink(Path.Combine(ProjectRoot, "file.sql"), outside);
            Directory.CreateSymbolicLink(Path.Combine(_db.DataDirectory, "backups"), sibling);
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or PlatformNotSupportedException
            || (OperatingSystem.IsWindows() && ex is IOException && (ex.HResult & 0xffff) == 1314))
        {
            Assert.Skip("Creating symbolic links requires elevated privileges or developer mode.");
        }
        Assert.Throws<InvalidOperationException>(() => ProjectService.ResolveSafePath(ProjectRoot, "link/new.sql"));
        Assert.Throws<InvalidOperationException>(() => ProjectService.ResolveSafePath(ProjectRoot, "file.sql"));
        Assert.Throws<InvalidOperationException>(() => _backups.MirrorDraft("p", "tab", "outside"));
    }

    [Fact]
    public void KeysAreDeterministicAndSafeEvenWithCollidingPrefixes()
    {
        foreach (var id in new[] { @"../..\aux:", "CON", "LPT1", "../", "é🔥", new string('a', 500) })
        {
            var key = BackupService.SafeKey(id);
            Assert.Matches("^[A-Za-z0-9_-]{0,32}_[a-f0-9]{16}$", key);
            Assert.Equal(key, BackupService.SafeKey(id));
            Assert.NotEqual(key, BackupService.SafeKey(id + "."));
            _backups.MirrorDraft(id, id, "draft");
            Assert.Equal("draft", File.ReadAllText(Draft(id, id)));
        }
    }

    [Fact]
    public void FailedAtomicReplacementCleansUpTemporaryFile()
    {
        var directory = Directory.CreateDirectory(Path.Combine(_db.DataDirectory, "backups")).FullName;
        var target = Directory.CreateDirectory(Path.Combine(directory, "workspace-state.json"));
        var error = Record.Exception(() => _backups.MirrorWorkspaceState("new state"));
        Assert.True(error is IOException or UnauthorizedAccessException);
        Assert.True(Directory.Exists(target.FullName));
        Assert.Empty(Directory.GetFiles(directory, "*.tmp"));
    }

    [Fact]
    public void SeededFilesAndExistingProjectsAreBackfilledOncePerSession()
    {
        var project = _projects.CreateProject(new("Sample", ProjectRoot, SeedSample: true));
        var manifest = Path.Combine(Mirror(project.Id), "project.json");
        Assert.True(File.Exists(manifest));
        Assert.NotEmpty(project.Files);
        foreach (var file in project.Files)
        {
            var content = File.ReadAllText(Path.Combine(ProjectRoot, file.RelativePath));
            Assert.Equal(content, _backups.TryReadProjectSqlFileBackup(project.Id, file.RelativePath));
        }

        var first = project.Files[0].RelativePath;
        var mirror = Path.Combine(Mirror(project.Id), "files", first);
        File.Delete(mirror);
        File.Delete(manifest);
        _projects.CreateProject(new("Reopen", ProjectRoot));
        Assert.True(File.Exists(manifest));
        Assert.True(File.Exists(mirror));

        File.Delete(mirror);
        var reopened = new ProjectService(_db);
        Assert.Single(reopened.ListProjects());
        Assert.True(File.Exists(mirror));
        File.Delete(mirror);
        Assert.Single(reopened.ListProjects());
        Assert.False(File.Exists(mirror));

        project.Files.Insert(0, project.Files[0] with { RelativePath = "../bad.sql" });
        _backups.BackfillProject(project, JsonSerializerOptions.Web);
        Assert.True(File.Exists(mirror));
    }

    [Fact]
    public void ProjectFilesRecoverFromBackupThenHistoryAndDeletionCapturesDisk()
    {
        var project = _projects.CreateProject(new("Test", ProjectRoot));
        var file = _projects.CreateSqlFile(project.Id, new("Demo", InitialContent: "original")).File;
        var path = Path.Combine(ProjectRoot, file.RelativePath);
        Assert.Equal("original", _backups.TryReadProjectSqlFileBackup(project.Id, file.RelativePath));
        _projects.UpdateSqlFile(project.Id, file.Id, new("updated"));
        Assert.False(_projects.GetSqlFile(project.Id, file.Id).RecoveredFromBackup);
        File.WriteAllText(Path.Combine(ProjectRoot, ".dbproj", "project.json"), "{");
        Assert.Equal(project.Id, Assert.Single(_projects.ListProjects()).Id);
        File.Delete(Path.Combine(ProjectRoot, ".dbproj", "project.json"));
        File.Delete(path);
        _db.RecordAutosaveSnapshot(project.Id, file.Id, "unsaved");
        var recovered = _projects.GetSqlFile(project.Id, file.Id);
        Assert.True(recovered.RecoveredFromBackup);
        Assert.Equal("updated", recovered.Content);
        File.Delete(Path.Combine(Mirror(project.Id), "files", file.RelativePath));
        recovered = _projects.GetSqlFile(project.Id, file.Id);
        Assert.True(recovered.RecoveredFromBackup);
        Assert.Equal("unsaved", recovered.Content);
        Assert.False(File.Exists(path));

        _projects.UpdateSqlFile(project.Id, file.Id, new("last save"));
        File.WriteAllText(path, "changed externally");
        _projects.DeleteSqlFile(project.Id, file.Id, deleteFromDisk: true);
        Assert.False(File.Exists(path));
        Assert.Equal("last save", _backups.TryReadProjectSqlFileBackup(project.Id, file.RelativePath));
        var last = Assert.Single(_db.ListFileHistory(project.Id, file.Id, 1));
        Assert.Equal("pre_delete", last.Trigger);
        Assert.Equal("changed externally", _db.GetFileHistoryDetail(last.Id)!.Content);
    }

    [Fact]
    public void ExternalHistoryUsesNormalizedPathsAndMirrorsImports()
    {
        var project = _projects.CreateProject(new("Test", ProjectRoot));
        var path = Path.Combine(_root, "Example.sql");
        var key = _projects.SaveExternalSqlFile(path, "first");
        var normalized = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? path.ToLowerInvariant() : path;
        Assert.Equal("ext_" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(normalized)))[..32], key);
        Assert.Equal(key, BackupService.ComputeExternalHistoryKey($" {Path.Combine(ProjectRoot, "..", "Example.sql")} "));
        Assert.Equal("save", Assert.Single(_db.ListFileHistory("__external__", key)).Trigger);
        Assert.Equal(key, _projects.SaveExternalSqlFile(path, "second", project.Id));
        Assert.Equal("second", _backups.TryReadExternalSqlFileBackup(path));
        Assert.Single(_db.ListFileHistory(project.Id, key));
        File.WriteAllText(path, "third");
        Assert.Equal(key, _projects.InspectExternalSqlFile(project.Id, path).HistoryKey);
        Assert.Equal("third", _backups.TryReadExternalSqlFileBackup(path));
        var imported = Path.Combine(ProjectRoot, "another.ddl");
        File.WriteAllText(imported, "import");
        var entry = _projects.RegisterExistingProjectFile(project.Id, imported);
        Assert.Equal("import", _backups.TryReadProjectSqlFileBackup(project.Id, entry.File.RelativePath));
    }

    [Fact]
    public void WorkspaceUsesRevisionChecksAndRecoversFromCorruptOrMissingRows()
    {
        Assert.Equal(new WorkspaceStateEnvelope(0, null, null), _db.GetWorkspaceState(_backups));
        var tab = new PersistedEditorTab("t", null, null, null, "Scratch", null, "scratch", "", false, false, null, null);
        var state = new WorkspaceStateSnapshot(1, "p", new(true, true, false, true, 100, 200, 300),
            new(ColorTheme: "dark", Keybindings: new() { ["save"] = "Ctrl+S" }), new()
            {
                ["p"] = [
                    tab,
                    tab with { TabId = "f", FileId = "dirty", IsDirty = true, Content = "edit" },
                    tab with { TabId = "c", FileId = "clean" },
                    tab with { TabId = "blank", Content = " " },
                    tab with { TabId = "ext", ExternalHistoryKey = "key", Content = "external" }
                ],
                ["other"] = [tab]
            }, new() { ["p"] = "t" });

        var (conflict, saved) = _db.SaveWorkspaceState(new(state, 0), _backups);
        Assert.False(conflict);
        Assert.Equal(1, saved.Revision);
        Assert.NotNull(saved.UpdatedAt);
        Assert.Equal("scratch", File.ReadAllText(Draft("p", "t")));
        Assert.Equal("edit", File.ReadAllText(Draft("p", "dirty")));
        Assert.Equal("external", File.ReadAllText(Draft("p", "key")));
        Assert.Equal(3, Directory.GetFiles(Path.Combine(Mirror("p"), "drafts")).Length);
        var reopened = new AppDatabase(new VaultService(null), _db.DataDirectory);
        var loaded = reopened.GetWorkspaceState(_backups);
        Assert.Equal("Ctrl+S", loaded.State!.Preferences!.Keybindings!["save"]);
        Assert.Equal("scratch", loaded.State.TabsByProject["p"][0].Content);

        var empty = state with { TabsByProject = new() { ["p"] = [] } };
        var stale = _db.SaveWorkspaceState(new(empty, 0), _backups);
        Assert.True(stale.Conflict);
        Assert.Equal(1, stale.Envelope.Revision);
        Assert.Equal(saved.UpdatedAt, stale.Envelope.UpdatedAt);
        Assert.True(File.Exists(Draft("p", "t")));
        ExecuteSql("UPDATE app_settings SET value_json = '{' WHERE key = 'workspace_state';");
        Assert.Equal(1, _db.GetWorkspaceState(_backups).Revision);
        Assert.Equal(2, _db.SaveWorkspaceState(new(empty, 1), _backups).Envelope.Revision);
        Assert.Empty(Directory.GetFiles(Path.Combine(Mirror("p"), "drafts")));
        Assert.True(File.Exists(Draft("other", "t")));
        ExecuteSql("DELETE FROM app_settings WHERE key = 'workspace_state';");
        Assert.Equal(2, _db.GetWorkspaceState(_backups).Revision);
        _backups.MirrorWorkspaceState("invalid");
        Assert.Null(_db.GetWorkspaceState(_backups).State);
    }

    [Fact]
    public async Task ConcurrentWorkspaceUpdatesHaveOneWinner()
    {
        var request = new SaveWorkspaceStateRequest(new(1, null, null, null, new(), new()), 0);
        var results = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ =>
            Task.Run(() => _db.SaveWorkspaceState(request, _backups), TestContext.Current.CancellationToken)));
        Assert.Single(results, x => !x.Conflict);
        Assert.All(results, x => Assert.Equal(1, x.Envelope.Revision));
    }

    [Fact]
    public void AutosaveDeduplicatesAndCoalescesWithinFixedWindowOnly()
    {
        var first = _db.RecordAutosaveSnapshot("p", "f", "first").Item!;
        Assert.Equal(new AutosaveSnapshotResponse(false), _db.RecordAutosaveSnapshot("p", "f", "first"));
        var older = DateTimeOffset.UtcNow.AddSeconds(-10);
        ExecuteSql($"UPDATE file_history SET created_at = '{older:O}' WHERE id = {first.Id};");
        var second = _db.RecordAutosaveSnapshot("p", "f", "é").Item!;
        Assert.Equal(first.Id, second.Id);
        Assert.Equal(older, second.CreatedAt);
        var detail = _db.GetFileHistoryDetail(first.Id)!;
        Assert.Equal(second, detail.Meta);
        Assert.Equal(2, second.SizeBytes);
        Assert.Equal("é", detail.Content);
        var third = _db.RecordAutosaveSnapshot("p", "f", "third", 1).Item!;
        Assert.NotEqual(second.Id, third.Id);
        var named = _db.RecordFileSnapshot("p", "f", "named", "autosave", "Keep")!;
        Assert.NotEqual(named.Id, _db.RecordAutosaveSnapshot("p", "f", "fourth").Item!.Id);
        var checkpoint = _db.RecordFileSnapshot("p", "f", "checkpoint", "checkpoint", "Baseline")!;
        Assert.NotEqual(checkpoint.Id, _db.RecordAutosaveSnapshot("p", "f", "final").Item!.Id);
        Assert.Equal("named", _db.GetFileHistoryDetail(named.Id)!.Content);
        Assert.Equal("checkpoint", _db.GetFileHistoryDetail(checkpoint.Id)!.Content);
    }

    [Fact]
    public void AutosaveNeverOverwritesExplicitSaveOfIdenticalContent()
    {
        var autoA = _db.RecordAutosaveSnapshot("p", "f-save", "SELECT 'A';").Item!;
        var saveA = _db.RecordFileSnapshot("p", "f-save", "SELECT 'A';", "save");
        Assert.NotNull(saveA);
        Assert.Equal("save", saveA!.Trigger);
        Assert.NotEqual(autoA.Id, saveA.Id);

        // Subsequent autosave within the 30-second coalescing window must create a new row, leaving save A immutable
        var autoB = _db.RecordAutosaveSnapshot("p", "f-save", "SELECT 'B';").Item!;
        Assert.NotEqual(saveA.Id, autoB.Id);
        Assert.NotEqual(autoA.Id, autoB.Id);
        Assert.Equal("SELECT 'A';", _db.GetFileHistoryDetail(saveA.Id)!.Content);
        Assert.Equal("SELECT 'B';", _db.GetFileHistoryDetail(autoB.Id)!.Content);
    }

    [Fact]
    public async Task ConcurrentAutosavesDeduplicateWithinTheTransaction()
    {
        var results = await Task.WhenAll(Enumerable.Range(0, 6).Select(_ =>
            Task.Run(() => _db.RecordAutosaveSnapshot("p", "f", "same"), TestContext.Current.CancellationToken)));
        Assert.Single(results, result => result.Recorded);
        Assert.Single(_db.ListFileHistory("p", "f"));
    }

    [Fact]
    public void ScratchRevertAndSaveAsPreserveHistoryAndRunsInTheRightProject()
    {
        var project = _projects.CreateProject(new("Test", ProjectRoot));
        var original = _db.RecordAutosaveSnapshot(project.Id, "tab", "first").Item!;
        Assert.Throws<InvalidOperationException>(() => _db.RevertDraftSnapshot("other", "tab", original.Id, "bad"));
        Assert.Throws<InvalidOperationException>(() => _db.RevertDraftSnapshot(project.Id, "bad", original.Id, "bad"));
        Assert.Equal(new DraftRevertResponse("first", original.Id),
            _db.RevertDraftSnapshot(project.Id, "tab", original.Id, "unsaved"));
        _db.RecordQueryRun("q1", project.Id, "c", null, "tab", "sql", 1, 1, null);
        _db.RecordQueryRun("q2", "other", "c", null, "tab", "sql", 1, 1, null);
        _db.RecordAutosaveSnapshot("other", "tab", "untouched");
        _backups.MirrorDraft(project.Id, "tab", "first");

        var file = _projects.CreateSqlFile(project.Id, new("Saved", InitialContent: "first", SourceHistoryFileId: "tab")).File;
        Assert.False(File.Exists(Draft(project.Id, "tab")));
        Assert.Empty(_db.ListFileHistory(project.Id, "tab"));
        var entries = _db.ListFileHistory(project.Id, file.Id);
        Assert.Equal(["create", "revert", "pre_revert", "autosave"], entries.Select(e => e.Trigger));
        Assert.Equal("unsaved", _db.GetFileHistoryDetail(entries[2].Id)!.Content);
        Assert.Equal(file.Id, Assert.Single(_db.ListQueryRuns(project.Id)).FileId);
        Assert.Equal("tab", Assert.Single(_db.ListQueryRuns("other")).FileId);
        Assert.Single(_db.ListFileHistory("other", "tab"));
    }
}
