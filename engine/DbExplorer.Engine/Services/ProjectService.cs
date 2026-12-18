using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.RegularExpressions;
using DbExplorer.Engine.Models;
using Microsoft.Data.Sqlite;

namespace DbExplorer.Engine.Services;

public sealed partial class ProjectService
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private readonly AppDatabase _appDb;
    private readonly ConcurrentDictionary<string, Lock> _projectLocks = new(StringComparer.Ordinal);

    private readonly BackupService _backups;
    private readonly ConcurrentDictionary<string, bool> _backfilled = new(StringComparer.Ordinal);

    public ProjectService(AppDatabase appDb, BackupService? backups = null)
    {
        _appDb = appDb;
        _backups = backups ?? new BackupService(appDb.DataDirectory);
    }

    private Lock GetProjectLock(string projectId) => _projectLocks.GetOrAdd(projectId, static _ => new Lock());

    public List<ProjectManifest> ListProjects()
    {
        var roots = _appDb.ListProjectRoots();
        var projects = new List<ProjectManifest>();
        foreach (var (id, _, rootPath) in roots)
        {
            ProjectManifest? manifest;
            lock (GetProjectLock(id))
            {
                manifest = TryLoadManifest(rootPath, id);
                if (manifest is not null && !_backfilled.ContainsKey(id))
                {
                    _backups.BackfillProject(manifest, JsonOptions);
                    _backfilled[id] = true;
                }
            }
            if (manifest is not null)
            {
                projects.Add(manifest);
            }
        }
        return projects;
    }

    public ProjectManifest EnsureDefaultSampleProject()
    {
        var existing = ListProjects();
        if (existing.Count > 0) return existing[0];

        var sampleRoot = Path.Combine(_appDb.DataDirectory, "SampleProject");
        return CreateProject(new CreateProjectRequest("Sample Store (SQLite)", sampleRoot, SeedSample: true));
    }

    public ProjectManifest CreateProject(CreateProjectRequest req)
    {
        var rootPath = Path.GetFullPath(req.RootPath);
        Directory.CreateDirectory(rootPath);
        Directory.CreateDirectory(ResolveSafePath(rootPath, "queries"));
        Directory.CreateDirectory(ResolveSafePath(rootPath, ".dbproj"));

        var known = _appDb.ListProjectRoots().FirstOrDefault(p => p.RootPath == rootPath);
        var existing = TryLoadManifest(rootPath, known.Id);
        if (existing is not null)
        {
            _appDb.UpsertProjectRoot(existing.Id, existing.Name, rootPath);
            _backups.BackfillProject(existing, JsonOptions);
            _backfilled[existing.Id] = true;
            return existing;
        }

        var manifest = new ProjectManifest
        {
            Id = $"proj_{Guid.NewGuid():N}",
            Name = req.Name.Trim(),
            RootPath = rootPath
        };

        if (req.SeedSample)
        {
            SeedSampleData(manifest);
        }

        SaveManifest(manifest);
        _appDb.UpsertProjectRoot(manifest.Id, manifest.Name, rootPath);
        return manifest;
    }

    public ProjectManifest GetProject(string projectId)
    {
        var root = _appDb.ListProjectRoots().FirstOrDefault(r => r.Id == projectId);
        if (string.IsNullOrWhiteSpace(root.RootPath))
        {
            throw new KeyNotFoundException($"Project '{projectId}' not found.");
        }

        lock (GetProjectLock(projectId))
        {
            var manifest = TryLoadManifest(root.RootPath, projectId);
            return manifest ?? throw new KeyNotFoundException($"Project '{projectId}' not found.");
        }
    }

    public ProjectManifest UpdateProject(string projectId, UpdateProjectRequest req)
    {
        lock (GetProjectLock(projectId))
        {
            var project = GetProject(projectId);
            var updated = project with { Name = req.Name.Trim() };
            SaveManifest(updated);
            _appDb.UpsertProjectRoot(updated.Id, updated.Name, updated.RootPath);
            return updated;
        }
    }

    public void DeleteProject(string projectId)
    {
        lock (GetProjectLock(projectId))
        {
            // Unregisters the project from the app index without deleting the user's SQL folder on disk
            _appDb.DeleteProjectRoot(projectId);
        }
    }

    public SqlFileContentResponse CreateSqlFile(string projectId, CreateSqlFileRequest req)
    {
        lock (GetProjectLock(projectId))
        {
            var project = GetProject(projectId);
            var folderSegment = string.IsNullOrWhiteSpace(req.Folder)
                ? string.Empty
                : string.Join('/', req.Folder.Split(['/', '\\'], StringSplitOptions.RemoveEmptyEntries).Select(Slugify));

            var relPath = string.IsNullOrWhiteSpace(req.RelativePath)
                ? (string.IsNullOrEmpty(folderSegment)
                    ? $"queries/{Slugify(req.DisplayName)}.sql"
                    : $"queries/{folderSegment}/{Slugify(req.DisplayName)}.sql")
                : req.RelativePath.Replace('\\', '/');

            var fullPath = ResolveSafePath(project.RootPath, relPath);
            Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);

            // Avoid overwriting an existing file with the same slug
            if (File.Exists(fullPath))
            {
                var baseName = Path.GetFileNameWithoutExtension(relPath);
                var dir = Path.GetDirectoryName(relPath)?.Replace('\\', '/') ?? "queries";
                relPath = $"{dir}/{baseName}-{Random.Shared.Next(100, 999)}.sql";
                fullPath = ResolveSafePath(project.RootPath, relPath);
            }

            var content = req.InitialContent ?? $"-- {req.DisplayName}\nSELECT 1;\n";
            File.WriteAllText(fullPath, content);

            var entry = new SqlFileEntry
            {
                Id = $"file_{Guid.NewGuid():N}",
                DisplayName = req.DisplayName.Trim(),
                RelativePath = relPath,
                Folder = string.IsNullOrWhiteSpace(req.Folder) ? null : req.Folder.Trim(),
                Tags = req.Tags?.Where(t => !string.IsNullOrWhiteSpace(t)).Select(t => t.Trim()).Distinct(StringComparer.OrdinalIgnoreCase).ToList() ?? [],
                DefaultConnectionId = req.DefaultConnectionId ?? project.Connections.FirstOrDefault()?.Id,
                DefaultDatabase = req.DefaultDatabase,
                UpdatedAt = DateTimeOffset.UtcNow
            };

            project.Files.Add(entry);
            SaveManifest(project);
            _backups.MirrorProjectSqlFile(project.Id, entry.RelativePath, content);
            if (!string.IsNullOrWhiteSpace(req.SourceHistoryFileId))
            {
                _appDb.MigrateFileHistoryAndRuns(project.Id, req.SourceHistoryFileId, entry.Id);
                _backups.DeleteDraft(project.Id, req.SourceHistoryFileId);
            }
            _appDb.RecordFileSnapshot(project.Id, entry.Id, content, "create", "Initial version");
            return new SqlFileContentResponse(entry, content);
        }
    }

    public SqlFileContentResponse GetSqlFile(string projectId, string fileId)
    {
        var project = GetProject(projectId);
        var entry = project.Files.FirstOrDefault(f => f.Id == fileId)
            ?? throw new KeyNotFoundException($"SQL file '{fileId}' not found.");

        var fullPath = ResolveSafePath(project.RootPath, entry.RelativePath);
        if (File.Exists(fullPath)) return new SqlFileContentResponse(entry, File.ReadAllText(fullPath));

        var recovered = _backups.TryReadProjectSqlFileBackup(project.Id, entry.RelativePath);
        if (recovered is null && _appDb.ListFileHistory(project.Id, entry.Id, 1).FirstOrDefault() is { } latest)
            recovered = _appDb.GetFileHistoryDetail(latest.Id)?.Content;
        return new SqlFileContentResponse(entry, recovered ?? string.Empty, RecoveredFromBackup: recovered is not null);
    }

    public SqlFileContentResponse UpdateSqlFile(string projectId, string fileId, UpdateSqlFileRequest req)
    {
        lock (GetProjectLock(projectId))
        {
            var project = GetProject(projectId);
            var idx = project.Files.FindIndex(f => f.Id == fileId);
            if (idx < 0) throw new KeyNotFoundException($"SQL file '{fileId}' not found.");

            var entry = project.Files[idx];
            var updated = entry with
            {
                DisplayName = string.IsNullOrWhiteSpace(req.DisplayName) ? entry.DisplayName : req.DisplayName.Trim(),
                DefaultConnectionId = req.DefaultConnectionId ?? entry.DefaultConnectionId,
                DefaultDatabase = req.DefaultDatabase ?? entry.DefaultDatabase,
                UpdatedAt = DateTimeOffset.UtcNow
            };

            var fullPath = ResolveSafePath(project.RootPath, updated.RelativePath);
            Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
            File.WriteAllText(fullPath, req.Content);

            project.Files[idx] = updated;
            SaveManifest(project);
            _backups.MirrorProjectSqlFile(project.Id, updated.RelativePath, req.Content);
            _appDb.RecordFileSnapshot(project.Id, updated.Id, req.Content, req.Trigger, req.Label);

            return new SqlFileContentResponse(updated, req.Content);
        }
    }

    public SqlFileEntry UpdateSqlFileMeta(string projectId, string fileId, UpdateSqlFileMetaRequest req)
    {
        lock (GetProjectLock(projectId))
        {
            var project = GetProject(projectId);
            var idx = project.Files.FindIndex(f => f.Id == fileId);
            if (idx < 0) throw new KeyNotFoundException($"SQL file '{fileId}' not found.");

            var entry = project.Files[idx];
            var updated = entry with
            {
                DisplayName = string.IsNullOrWhiteSpace(req.DisplayName) ? entry.DisplayName : req.DisplayName.Trim(),
                Folder = req.Folder is null ? entry.Folder : (string.IsNullOrWhiteSpace(req.Folder) ? null : req.Folder.Trim()),
                Description = req.Description ?? entry.Description,
                Tags = req.Tags is null
                    ? entry.Tags
                    : req.Tags.Where(t => !string.IsNullOrWhiteSpace(t)).Select(t => t.Trim()).Distinct(StringComparer.OrdinalIgnoreCase).ToList(),
                DefaultConnectionId = req.DefaultConnectionId ?? entry.DefaultConnectionId,
                DefaultDatabase = req.DefaultDatabase ?? entry.DefaultDatabase,
                UpdatedAt = DateTimeOffset.UtcNow
            };

            project.Files[idx] = updated;
            SaveManifest(project);
            return updated;
        }
    }

    public void DeleteSqlFile(string projectId, string fileId, bool deleteFromDisk = false)
    {
        lock (GetProjectLock(projectId))
        {
            var project = GetProject(projectId);
            var idx = project.Files.FindIndex(f => f.Id == fileId);
            if (idx < 0) return;

            var entry = project.Files[idx];
            if (deleteFromDisk)
            {
                var fullPath = ResolveSafePath(project.RootPath, entry.RelativePath);
                if (File.Exists(fullPath))
                {
                    _appDb.RecordFileSnapshot(project.Id, entry.Id, File.ReadAllText(fullPath),
                        "pre_delete", $"Before removing {entry.DisplayName}");
                    File.Delete(fullPath);
                }
            }
            project.Files.RemoveAt(idx);
            SaveManifest(project);
        }
    }

    private static readonly HashSet<string> SupportedSqlExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".sql", ".ddl", ".dml"
    };

    public ExternalSqlFileInspectResponse InspectExternalSqlFile(string projectId, string filePath)
    {
        if (string.IsNullOrWhiteSpace(filePath))
        {
            throw new ArgumentException("File path is required.", nameof(filePath));
        }

        var fullPath = Path.GetFullPath(filePath.Trim());
        EnsureSupportedSqlExtension(fullPath);

        if (!File.Exists(fullPath))
        {
            throw new FileNotFoundException($"SQL file not found: '{fullPath}'.", fullPath);
        }

        var info = new FileInfo(fullPath);
        if (info.Length > 10 * 1024 * 1024)
        {
            throw new InvalidOperationException("SQL file exceeds the 10 MB editor limit.");
        }

        var project = GetProject(projectId);
        if (IsInternalProjectMetadataPath(fullPath, project.RootPath))
        {
            throw new InvalidOperationException("Internal project metadata files inside '.dbproj' cannot be opened as SQL files.");
        }

        var isInProject = IsPathInsideDirectory(fullPath, project.RootPath);
        string? existingFileId = null;
        string? relativePath = null;

        if (isInProject)
        {
            relativePath = Path.GetRelativePath(project.RootPath, fullPath).Replace('\\', '/');
            ResolveSafePath(project.RootPath, relativePath);
            var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
                ? StringComparison.OrdinalIgnoreCase
                : StringComparison.Ordinal;
            var match = project.Files.FirstOrDefault(f =>
            {
                try
                {
                    return string.Equals(ResolveSafePath(project.RootPath, f.RelativePath), fullPath, comparison);
                }
                catch
                {
                    return false;
                }
            });
            existingFileId = match?.Id;
        }

        var content = File.ReadAllText(fullPath);
        var historyKey = _backups.MirrorExternalSqlFile(fullPath, content);
        return new ExternalSqlFileInspectResponse(fullPath, Path.GetFileName(fullPath), content,
            isInProject, existingFileId, relativePath, historyKey);
    }

    public SqlFileContentResponse RegisterExistingProjectFile(string projectId, string filePath, string? displayName = null)
    {
        lock (GetProjectLock(projectId))
        {
            var inspected = InspectExternalSqlFile(projectId, filePath);
            if (!inspected.IsInProject || string.IsNullOrWhiteSpace(inspected.RelativePath))
            {
                throw new InvalidOperationException("File is outside the current project directory.");
            }

            var project = GetProject(projectId);
            if (IsInternalProjectMetadataPath(inspected.AbsolutePath, project.RootPath))
            {
                throw new InvalidOperationException("Internal project metadata files inside '.dbproj' cannot be registered as SQL files.");
            }

            if (!string.IsNullOrWhiteSpace(inspected.ExistingFileId))
            {
                return GetSqlFile(projectId, inspected.ExistingFileId);
            }

            var relPath = inspected.RelativePath.Replace('\\', '/');
            var parentDir = Path.GetDirectoryName(relPath)?.Replace('\\', '/').Trim('/') ?? string.Empty;
            string? folder = null;
            if (parentDir.StartsWith("queries/", StringComparison.OrdinalIgnoreCase))
            {
                folder = parentDir["queries/".Length..];
            }
            else if (!string.IsNullOrEmpty(parentDir) && !parentDir.Equals("queries", StringComparison.OrdinalIgnoreCase))
            {
                folder = parentDir;
            }

            var friendlyName = string.IsNullOrWhiteSpace(displayName)
                ? Path.GetFileNameWithoutExtension(inspected.FileName)
                : displayName.Trim();

            var entry = new SqlFileEntry
            {
                Id = $"file_{Guid.NewGuid():N}",
                DisplayName = friendlyName,
                RelativePath = relPath,
                Folder = string.IsNullOrWhiteSpace(folder) ? null : folder,
                Tags = [],
                DefaultConnectionId = project.Connections.FirstOrDefault()?.Id,
                UpdatedAt = DateTimeOffset.UtcNow
            };

            project.Files.Add(entry);
            SaveManifest(project);
            _backups.MirrorProjectSqlFile(project.Id, entry.RelativePath, inspected.Content);
            _appDb.RecordFileSnapshot(project.Id, entry.Id, inspected.Content, "import", "Opened from project folder");
            return new SqlFileContentResponse(entry, inspected.Content);
        }
    }

    public string SaveExternalSqlFile(string filePath, string content, string? projectId = null)
    {
        if (string.IsNullOrWhiteSpace(filePath))
        {
            throw new ArgumentException("File path is required.", nameof(filePath));
        }
        var trimmed = filePath.Trim();
        if (!Path.IsPathRooted(trimmed))
        {
            throw new InvalidOperationException("External file path must be an absolute path.");
        }
        var fullPath = Path.GetFullPath(trimmed);
        EnsureSupportedSqlExtension(fullPath);
        if (ContainsInternalMetadataSegment(fullPath))
        {
            throw new InvalidOperationException("Internal project metadata files inside '.dbproj' cannot be overwritten as SQL files.");
        }

        var dir = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrWhiteSpace(dir))
        {
            Directory.CreateDirectory(dir);
        }
        content ??= string.Empty;
        File.WriteAllText(fullPath, content);
        var historyKey = _backups.MirrorExternalSqlFile(fullPath, content);
        _appDb.RecordFileSnapshot(projectId ?? "__external__", historyKey, content, "save");
        return historyKey;
    }

    private static void EnsureSupportedSqlExtension(string fullPath)
    {
        var ext = Path.GetExtension(fullPath);
        if (string.IsNullOrWhiteSpace(ext) || !SupportedSqlExtensions.Contains(ext))
        {
            throw new InvalidOperationException("Only SQL files (.sql, .ddl, .dml) are supported.");
        }
    }

    private static bool IsInternalProjectMetadataPath(string fullFilePath, string projectRootPath)
    {
        var dbProjDir = Path.Combine(Path.GetFullPath(projectRootPath), ".dbproj");
        return IsPathInsideDirectory(fullFilePath, dbProjDir) || ContainsInternalMetadataSegment(fullFilePath);
    }

    private static bool ContainsInternalMetadataSegment(string fullPath)
    {
        var segments = fullPath.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries);
        return segments.Any(s => s.Equals(".dbproj", StringComparison.OrdinalIgnoreCase));
    }

    private static bool IsPathInsideDirectory(string fullFilePath, string rootPath)
    {
        var fullRoot = Path.GetFullPath(rootPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
            + Path.DirectorySeparatorChar;
        var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;
        return fullFilePath.StartsWith(fullRoot, comparison);
    }

    public SqlFileContentResponse RevertSqlFile(string projectId, string fileId, long historyId, string? currentBufferContent = null)
    {
        var detail = _appDb.GetFileHistoryDetail(historyId)
            ?? throw new KeyNotFoundException($"History snapshot '{historyId}' not found.");
        if (detail.Meta.ProjectId != projectId || detail.Meta.FileId != fileId)
        {
            throw new InvalidOperationException("History snapshot does not belong to the requested file.");
        }

        // Capture the live editor buffer (or current disk content) BEFORE reverting so undo always restores pre-revert work
        var preRevertContent = currentBufferContent;
        if (preRevertContent is null)
        {
            var currentFile = GetSqlFile(projectId, fileId);
            preRevertContent = currentFile.Content;
        }
        _appDb.RecordFileSnapshot(projectId, fileId, preRevertContent, "pre_revert", $"Before revert to #{historyId}");

        return UpdateSqlFile(projectId, fileId, new UpdateSqlFileRequest(
            detail.Content,
            Trigger: "revert",
            Label: $"Reverted to snapshot #{historyId}"
        ));
    }

    public ConnectionConfig UpsertConnection(string projectId, UpsertConnectionRequest req)
    {
        lock (GetProjectLock(projectId))
        {
            var project = GetProject(projectId);
            var conn = req.Connection;
            if (string.IsNullOrWhiteSpace(conn.Id))
            {
                conn = conn with { Id = $"conn_{Guid.NewGuid():N}" };
            }

            var existingIdx = project.Connections.FindIndex(c => c.Id == conn.Id);
            var secretRef = existingIdx >= 0 ? project.Connections[existingIdx].SecretRef : conn.SecretRef;

            if (req.ClearPassword)
            {
                _appDb.DeleteSecret(secretRef);
                secretRef = null;
            }
            else if (!string.IsNullOrEmpty(req.Password))
            {
                secretRef = _appDb.SaveSecret(secretRef, req.Password);
            }

            conn = conn with { SecretRef = secretRef };
            if (existingIdx >= 0) project.Connections[existingIdx] = conn;
            else project.Connections.Add(conn);

            SaveManifest(project);
            return conn;
        }
    }

    public ConnectionConfig DuplicateConnection(string projectId, string connectionId)
    {
        lock (GetProjectLock(projectId))
        {
            var project = GetProject(projectId);
            var sourceIdx = project.Connections.FindIndex(c => c.Id == connectionId);
            if (sourceIdx < 0)
            {
                throw new KeyNotFoundException($"Connection '{connectionId}' not found.");
            }

            var source = project.Connections[sourceIdx];
            var copyName = GenerateDuplicateConnectionName(source.Name, project.Connections);

            string? clonedSecretRef = null;
            if (!string.IsNullOrWhiteSpace(source.SecretRef))
            {
                try
                {
                    var plaintext = _appDb.GetSecret(source.SecretRef);
                    if (!string.IsNullOrEmpty(plaintext))
                    {
                        clonedSecretRef = _appDb.SaveSecret(null, plaintext);
                    }
                }
                catch (System.Security.Cryptography.CryptographicException)
                {
                    clonedSecretRef = null;
                }
            }

            var duplicate = source with
            {
                Id = $"conn_{Guid.NewGuid():N}",
                Name = copyName,
                SecretRef = clonedSecretRef,
                VisibleDatabases = source.VisibleDatabases is not null ? [.. source.VisibleDatabases] : null
            };

            project.Connections.Insert(sourceIdx + 1, duplicate);
            SaveManifest(project);
            return duplicate;
        }
    }

    private static string GenerateDuplicateConnectionName(string sourceName, List<ConnectionConfig> existing)
    {
        var baseName = System.Text.RegularExpressions.Regex.Replace(
            sourceName.Trim(),
            @"\s+\(Copy(?:\s+\d+)?\)$",
            string.Empty,
            System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        if (string.IsNullOrWhiteSpace(baseName))
        {
            baseName = sourceName.Trim();
        }

        var usedNames = existing
            .Select(c => c.Name.Trim())
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

        var candidate = $"{baseName} (Copy)";
        if (!usedNames.Contains(candidate))
        {
            return candidate;
        }

        for (var n = 2; ; n++)
        {
            candidate = $"{baseName} (Copy {n})";
            if (!usedNames.Contains(candidate))
            {
                return candidate;
            }
        }
    }

    public void DeleteConnection(string projectId, string connectionId)
    {
        lock (GetProjectLock(projectId))
        {
            var project = GetProject(projectId);
            var idx = project.Connections.FindIndex(c => c.Id == connectionId);
            if (idx < 0) return;

            var conn = project.Connections[idx];
            project.Connections.RemoveAt(idx);
            _appDb.DeleteSecret(conn.SecretRef);

            for (var i = 0; i < project.Files.Count; i++)
            {
                if (project.Files[i].DefaultConnectionId == connectionId)
                {
                    project.Files[i] = project.Files[i] with { DefaultConnectionId = null, DefaultDatabase = null };
                }
            }

            SaveManifest(project);
        }
    }

    public SshProfile UpsertSshProfile(string projectId, UpsertSshProfileRequest req)
    {
        lock (GetProjectLock(projectId))
        {
            var project = GetProject(projectId);
            var profile = req.Profile;
            if (string.IsNullOrWhiteSpace(profile.Id))
            {
                profile = profile with { Id = $"ssh_{Guid.NewGuid():N}" };
            }

            var existingIdx = project.SshProfiles.FindIndex(s => s.Id == profile.Id);
            var existing = existingIdx >= 0 ? project.SshProfiles[existingIdx] : null;
            var secretRef = existing?.SecretRef ?? profile.SecretRef;
            var authTypeChanged = existing is not null && existing.AuthType != profile.AuthType;

            if (req.ClearSecret || (authTypeChanged && string.IsNullOrEmpty(req.Secret)))
            {
                _appDb.DeleteSecret(secretRef);
                secretRef = null;
            }
            else if (!string.IsNullOrEmpty(req.Secret))
            {
                secretRef = _appDb.SaveSecret(secretRef, req.Secret);
            }

            profile = profile with { SecretRef = secretRef };
            if (existingIdx >= 0) project.SshProfiles[existingIdx] = profile;
            else project.SshProfiles.Add(profile);

            SaveManifest(project);
            return profile;
        }
    }

    public void DeleteSshProfile(string projectId, string sshProfileId)
    {
        lock (GetProjectLock(projectId))
        {
            var project = GetProject(projectId);
            var idx = project.SshProfiles.FindIndex(s => s.Id == sshProfileId);
            if (idx < 0) return;

            var profile = project.SshProfiles[idx];
            var dependentConnections = project.Connections
                .Where(c => c.SshProfileId == sshProfileId)
                .Select(c => c.Name)
                .ToList();

            if (dependentConnections.Count > 0)
            {
                throw new InvalidOperationException(
                    $"Cannot delete SSH profile '{profile.Name}' while it is used by connection(s): {string.Join(", ", dependentConnections)}. Reassign or delete those connections first.");
            }

            project.SshProfiles.RemoveAt(idx);
            _appDb.DeleteSecret(profile.SecretRef);
            SaveManifest(project);
        }
    }

    private void SeedSampleData(ProjectManifest manifest)
    {
        var sampleDbPath = ResolveSafePath(manifest.RootPath, "sample-store.sqlite");
        using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = sampleDbPath }.ToString()))
        {
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE IF NOT EXISTS customers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    full_name TEXT NOT NULL,
                    email TEXT NOT NULL UNIQUE,
                    tier TEXT NOT NULL DEFAULT 'standard',
                    active INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL DEFAULT (datetime('now'))
                );

                CREATE TABLE IF NOT EXISTS orders (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    customer_id INTEGER NOT NULL REFERENCES customers(id),
                    status TEXT NOT NULL,
                    total_cents INTEGER NOT NULL,
                    notes TEXT NULL,
                    ordered_at TEXT NOT NULL DEFAULT (datetime('now'))
                );

                INSERT OR IGNORE INTO customers (id, full_name, email, tier, active) VALUES
                    (1, 'Ada Lovelace', 'ada@analytical.io', 'enterprise', 1),
                    (2, 'Grace Hopper', 'grace@compiler.dev', 'enterprise', 1),
                    (3, 'Linus Torvalds', 'linus@kernel.org', 'pro', 1),
                    (4, 'Margaret Hamilton', 'margaret@apollo.space', 'pro', 1),
                    (5, 'Donald Knuth', 'knuth@tex.edu', 'standard', 1);

                INSERT OR IGNORE INTO orders (id, customer_id, status, total_cents, notes) VALUES
                    (101, 1, 'shipped', 42500, 'Priority delivery'),
                    (102, 1, 'pending', 18900, 'Verify billing address'),
                    (103, 2, 'shipped', 99000, 'Annual license'),
                    (104, 3, 'processing', 12000, NULL),
                    (105, 4, 'shipped', 64000, 'Flight-ready packaging');
                """;
            cmd.ExecuteNonQuery();
        }

        var connId = $"conn_{Guid.NewGuid():N}";
        manifest.Connections.Add(new ConnectionConfig
        {
            Id = connId,
            Name = "Sample Store (Local SQLite)",
            Kind = DatabaseKind.Sqlite,
            FilePath = sampleDbPath
        });

        var file1Path = "queries/active-customers.sql";
        var file1V1 = "-- Active Customers (Editable Grid Demo)\nSELECT id, full_name, email, tier, active\nFROM customers\nORDER BY id;\n";
        var file1V2 = "-- Active Customers (Editable Grid Demo)\n-- Tip: Double-click any cell in the results grid below to stage inline edits!\nSELECT id, full_name, email, tier, active\nFROM customers\nWHERE active = 1\nORDER BY id;\n";
        File.WriteAllText(ResolveSafePath(manifest.RootPath, file1Path), file1V2);
        _backups.MirrorProjectSqlFile(manifest.Id, file1Path, file1V2);

        var file1 = new SqlFileEntry
        {
            Id = $"file_{Guid.NewGuid():N}",
            DisplayName = "Active Customers (Editable)",
            RelativePath = file1Path,
            Description = "Single-table query with primary key — supports DataGrip-style inline editing",
            Tags = ["customers", "editable"],
            DefaultConnectionId = connId
        };
        manifest.Files.Add(file1);
        _appDb.RecordFileSnapshot(manifest.Id, file1.Id, file1V1, "create", "Initial query");
        _appDb.RecordFileSnapshot(manifest.Id, file1.Id, file1V2, "save", "Added active filter");

        var file2Path = "queries/revenue-by-customer.sql";
        var file2Sql = "-- Customer Order Summary (Read-Only Aggregate)\nSELECT c.full_name, c.tier, COUNT(o.id) AS order_count, ROUND(SUM(o.total_cents) / 100.0, 2) AS total_usd\nFROM customers c\nLEFT JOIN orders o ON o.customer_id = c.id\nGROUP BY c.id, c.full_name, c.tier\nORDER BY total_usd DESC;\n";
        File.WriteAllText(ResolveSafePath(manifest.RootPath, file2Path), file2Sql);
        _backups.MirrorProjectSqlFile(manifest.Id, file2Path, file2Sql);

        var file2 = new SqlFileEntry
        {
            Id = $"file_{Guid.NewGuid():N}",
            DisplayName = "Revenue by Customer",
            RelativePath = file2Path,
            Description = "Joined aggregate summary",
            Tags = ["reporting", "orders"],
            DefaultConnectionId = connId
        };
        manifest.Files.Add(file2);
        _appDb.RecordFileSnapshot(manifest.Id, file2.Id, file2Sql, "create", "Initial report");
    }

    private static string ManifestPath(string rootPath) => ResolveSafePath(rootPath, ".dbproj/project.json");

    private ProjectManifest? TryLoadManifest(string rootPath, string? projectId = null)
    {
        try
        {
            var path = ManifestPath(rootPath);
            if (File.Exists(path))
            {
                var parsed = JsonSerializer.Deserialize<ProjectManifest>(File.ReadAllText(path), JsonOptions);
                if (parsed is not null) return parsed with { RootPath = rootPath };
            }
        }
        catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException)
        {
            if (projectId is null) throw;
        }

        return projectId is null ? null : _backups.TryReadProjectManifestBackup(projectId, rootPath, JsonOptions);
    }

    private void SaveManifest(ProjectManifest manifest)
    {
        SafeFile.WriteAtomic(ManifestPath(manifest.RootPath), JsonSerializer.Serialize(manifest, JsonOptions));
        _backups.MirrorProjectManifest(manifest, JsonOptions);
    }

    internal static string ResolveSafePath(string rootPath, string relativePath) =>
        SafeFile.ResolveSafePath(rootPath, relativePath);

    private static string Slugify(string name)
    {
        var slug = NonAlphaNumRegex().Replace(name.ToLowerInvariant(), "-").Trim('-');
        return string.IsNullOrWhiteSpace(slug) ? "query" : slug;
    }

    [GeneratedRegex("[^a-z0-9]+")]
    private static partial Regex NonAlphaNumRegex();
}
