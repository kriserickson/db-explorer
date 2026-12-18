using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DbExplorer.Engine.Models;

namespace DbExplorer.Engine.Services;

public sealed class BackupService(string dataDirectory)
{
    private readonly Lock _draftLock = new();

    public static string SafeKey(string id)
    {
        var prefix = new string(id.Where(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_').Take(32).ToArray());
        // The hash suffix also prevents a bare Windows device name, e.g. CON or COM1.
        return $"{prefix}_{Hash(id)[..16]}";
    }

    private static string Hash(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    public static string ComputeExternalHistoryKey(string filePath)
    {
        var path = Path.GetFullPath(filePath.Trim());
        if (OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()) path = path.ToLowerInvariant();
        return "ext_" + Hash(path)[..32];
    }

    // Start at the trusted data directory. Even links between two projects could
    // cause one project's draft cleanup to erase another project's files.
    private string BackupPath(string relative) =>
        SafeFile.ResolveSafePath(dataDirectory, $"backups/{relative}", allowInternalLinks: false);

    private string ProjectPath(string projectId, string relative) =>
        BackupPath($"projects/{SafeKey(projectId)}/{relative}");

    private string SqlPath(string projectId, string relativePath) =>
        SafeFile.ResolveSafePath(ProjectPath(projectId, "files"), relativePath, allowInternalLinks: false);

    private static string? TryRead(string path)
    {
        try { return File.ReadAllText(path); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }

    public void MirrorWorkspaceState(string json) => SafeFile.WriteAtomic(BackupPath("workspace-state.json"), json);
    public string? TryReadWorkspaceStateBackup() => TryRead(BackupPath("workspace-state.json"));

    public void MirrorProjectManifest(ProjectManifest manifest, JsonSerializerOptions jsonOptions) =>
        SafeFile.WriteAtomic(ProjectPath(manifest.Id, "project.json"), JsonSerializer.Serialize(manifest, jsonOptions));

    public ProjectManifest? TryReadProjectManifestBackup(string projectId, string rootPath, JsonSerializerOptions jsonOptions)
    {
        var json = TryRead(ProjectPath(projectId, "project.json"));
        if (json is null) return null;
        try
        {
            var manifest = JsonSerializer.Deserialize<ProjectManifest>(json, jsonOptions);
            return manifest?.Id == projectId ? manifest with { RootPath = rootPath } : null;
        }
        catch (JsonException) { return null; }
    }

    public void MirrorProjectSqlFile(string projectId, string relativePath, string content) =>
        SafeFile.WriteAtomic(SqlPath(projectId, relativePath), content);

    public string? TryReadProjectSqlFileBackup(string projectId, string relativePath) =>
        TryRead(SqlPath(projectId, relativePath));

    public void MirrorDraft(string projectId, string draftKey, string content)
    {
        lock (_draftLock)
            SafeFile.WriteAtomic(ProjectPath(projectId, $"drafts/{SafeKey(draftKey)}.sql"), content);
    }

    public void DeleteDraft(string projectId, string draftKey)
    {
        lock (_draftLock)
        {
            var path = ProjectPath(projectId, $"drafts/{SafeKey(draftKey)}.sql");
            if (File.Exists(path)) File.Delete(path);
        }
    }

    public void SyncProjectDrafts(string projectId, IReadOnlyDictionary<string, string> activeDrafts)
    {
        lock (_draftLock)
        {
            var directory = ProjectPath(projectId, "drafts");
            var keep = new HashSet<string>(StringComparer.Ordinal);
            foreach (var (key, content) in activeDrafts)
            {
                var name = $"{SafeKey(key)}.sql";
                keep.Add(name);
                SafeFile.WriteAtomic(ProjectPath(projectId, $"drafts/{name}"), content);
            }

            if (!Directory.Exists(directory)) return;
            foreach (var file in Directory.EnumerateFiles(directory, "*.sql"))
            {
                if (!keep.Contains(Path.GetFileName(file))) File.Delete(file);
            }
        }
    }

    public string MirrorExternalSqlFile(string filePath, string content)
    {
        var key = ComputeExternalHistoryKey(filePath);
        SafeFile.WriteAtomic(BackupPath($"external/{key}.sql"), content);
        return key;
    }

    public string? TryReadExternalSqlFileBackup(string filePath) =>
        TryRead(BackupPath($"external/{ComputeExternalHistoryKey(filePath)}.sql"));

    public void BackfillProject(ProjectManifest manifest, JsonSerializerOptions jsonOptions)
    {
        MirrorProjectManifest(manifest, jsonOptions);
        foreach (var file in manifest.Files)
        {
            try
            {
                var path = SafeFile.ResolveSafePath(manifest.RootPath, file.RelativePath);
                if (File.Exists(path)) MirrorProjectSqlFile(manifest.Id, file.RelativePath, File.ReadAllText(path));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException or ArgumentException)
            {
                // A missing, inaccessible or unsafe entry must not prevent recovery of the rest.
            }
        }
    }
}

internal static class SafeFile
{
    internal static string ResolveSafePath(string rootPath, string relativePath, bool allowInternalLinks = true)
    {
        if (string.IsNullOrWhiteSpace(relativePath) || Path.IsPathRooted(relativePath)
            || relativePath[0] == '\\' || relativePath.Split('/', '\\').Contains(".."))
            throw new InvalidOperationException("Expected a relative file path without traversal.");

        var fullRoot = Path.GetFullPath(rootPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
            + Path.DirectorySeparatorChar;
        var normalized = relativePath.Replace('\\', Path.DirectorySeparatorChar).Replace('/', Path.DirectorySeparatorChar);
        var combined = Path.GetFullPath(Path.Combine(fullRoot, normalized));
        var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

        CheckPath(combined, 0);
        return combined;

        void CheckPath(string path, int depth)
        {
            if (!path.StartsWith(fullRoot, comparison) || depth > 40)
                throw new InvalidOperationException("File path escapes its root or contains a link cycle.");

            var current = fullRoot;
            foreach (var segment in path[fullRoot.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
            {
                current = Path.Combine(current, segment);
                FileAttributes attributes;
                try { attributes = File.GetAttributes(current); }
                catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException) { break; }
                if (!attributes.HasFlag(FileAttributes.ReparsePoint)) continue;
                if (!allowInternalLinks) throw new InvalidOperationException("Links are not allowed in backup paths.");

                FileSystemInfo link = attributes.HasFlag(FileAttributes.Directory)
                    ? new DirectoryInfo(current) : new FileInfo(current);
                var target = link.ResolveLinkTarget(returnFinalTarget: true)
                    ?? throw new InvalidOperationException("Could not resolve a file link.");
                // A link's destination can itself have a linked parent.
                CheckPath(target.FullName, depth + 1);
            }
        }
    }

    internal static void WriteAtomic(string path, string content)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var tmp = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            File.WriteAllText(tmp, content);
            File.Move(tmp, path, overwrite: true);
        }
        catch
        {
            try { File.Delete(tmp); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            throw;
        }
    }
}
