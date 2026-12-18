using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DbExplorer.Engine.Models;
using Microsoft.Data.Sqlite;

namespace DbExplorer.Engine.Services;

public sealed class UnreadableCredentialException(CredentialKind kind, string message, Exception? cause = null)
    : Exception(message, cause)
{
    public CredentialKind Kind { get; } = kind;
}

public sealed class AppDatabase
{
    private readonly string _connectionString;
    private readonly VaultService _vault;
    private readonly Lock _workspaceLock = new();

    public string DataDirectory { get; }

    public AppDatabase(VaultService vault, string? customDataDir = null)
    {
        _vault = vault;
        DataDirectory = customDataDir
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "DbExplorer");
        Directory.CreateDirectory(DataDirectory);

        var dbPath = Path.Combine(DataDirectory, "dbexplorer.sqlite");
        _connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Cache = SqliteCacheMode.Shared
        }.ToString();

        InitializeSchema();
    }

    private SqliteConnection Open()
    {
        var conn = new SqliteConnection(_connectionString);
        conn.Open();
        using var pragma = conn.CreateCommand();
        pragma.CommandText = "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;";
        pragma.ExecuteNonQuery();
        return conn;
    }

    private void InitializeSchema()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS projects_index (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                root_path TEXT NOT NULL UNIQUE,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS vault_secrets (
                secret_id TEXT PRIMARY KEY,
                nonce BLOB NOT NULL,
                ciphertext BLOB NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS file_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_id TEXT NOT NULL,
                file_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                trigger TEXT NOT NULL,
                label TEXT NULL,
                sha256 TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                content_gzip BLOB NOT NULL
            );
            CREATE INDEX IF NOT EXISTS ix_file_history_lookup
                ON file_history(project_id, file_id, id DESC);

            CREATE TABLE IF NOT EXISTS schema_cache (
                connection_id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                database_name TEXT NOT NULL,
                refreshed_at TEXT NOT NULL,
                payload_json TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS query_runs (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                connection_id TEXT NOT NULL,
                database_name TEXT NULL,
                file_id TEXT NULL,
                sql_text TEXT NOT NULL,
                started_at TEXT NOT NULL,
                duration_ms INTEGER NOT NULL,
                row_count INTEGER NOT NULL,
                error TEXT NULL
            );
            """;
        cmd.ExecuteNonQuery();

        // Migrate existing query_runs table if created before database_name column was added
        using var colCheck = conn.CreateCommand();
        colCheck.CommandText = "PRAGMA table_info(query_runs);";
        var hasDatabaseCol = false;
        using (var r = colCheck.ExecuteReader())
        {
            while (r.Read())
            {
                if (r.GetString(1).Equals("database_name", StringComparison.OrdinalIgnoreCase))
                {
                    hasDatabaseCol = true;
                    break;
                }
            }
        }
        if (!hasDatabaseCol)
        {
            using var alter = conn.CreateCommand();
            alter.CommandText = "ALTER TABLE query_runs ADD COLUMN database_name TEXT NULL;";
            alter.ExecuteNonQuery();
        }
    }

    public List<(string Id, string Name, string RootPath)> ListProjectRoots()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT id, name, root_path FROM projects_index ORDER BY updated_at DESC;";
        using var reader = cmd.ExecuteReader();
        var results = new List<(string, string, string)>();
        while (reader.Read())
        {
            results.Add((reader.GetString(0), reader.GetString(1), reader.GetString(2)));
        }
        return results;
    }

    public void UpsertProjectRoot(string id, string name, string rootPath)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO projects_index (id, name, root_path, updated_at)
            VALUES ($id, $name, $root_path, $updated_at)
            ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                root_path = excluded.root_path,
                updated_at = excluded.updated_at;
            """;
        cmd.Parameters.AddWithValue("$id", id);
        cmd.Parameters.AddWithValue("$name", name);
        cmd.Parameters.AddWithValue("$root_path", rootPath);
        cmd.Parameters.AddWithValue("$updated_at", DateTimeOffset.UtcNow.ToString("O"));
        cmd.ExecuteNonQuery();
    }

    public void DeleteProjectRoot(string id)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM projects_index WHERE id = $id;";
        cmd.Parameters.AddWithValue("$id", id);
        cmd.ExecuteNonQuery();
    }

    public void DeleteSecret(string? secretRef)
    {
        if (string.IsNullOrWhiteSpace(secretRef)) return;
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM vault_secrets WHERE secret_id = $id;";
        cmd.Parameters.AddWithValue("$id", secretRef);
        cmd.ExecuteNonQuery();
    }

    public string SaveSecret(string? existingRef, string plaintext)
    {
        var secretId = string.IsNullOrWhiteSpace(existingRef) ? $"sec_{Guid.NewGuid():N}" : existingRef;
        var (nonce, cipher) = _vault.Encrypt(plaintext);
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO vault_secrets (secret_id, nonce, ciphertext, updated_at)
            VALUES ($id, $nonce, $cipher, $updated_at)
            ON CONFLICT(secret_id) DO UPDATE SET
                nonce = excluded.nonce,
                ciphertext = excluded.ciphertext,
                updated_at = excluded.updated_at;
            """;
        cmd.Parameters.AddWithValue("$id", secretId);
        cmd.Parameters.AddWithValue("$nonce", nonce);
        cmd.Parameters.AddWithValue("$cipher", cipher);
        cmd.Parameters.AddWithValue("$updated_at", DateTimeOffset.UtcNow.ToString("O"));
        cmd.ExecuteNonQuery();
        return secretId;
    }

    public string? GetDatabasePassword(ConnectionConfig config)
    {
        if (config.Kind == DatabaseKind.Sqlite || (config.Kind == DatabaseKind.SqlServer &&
            (config.SqlServerAuthMode != SqlServerAuthMode.SqlLogin || string.IsNullOrWhiteSpace(config.Username))))
        {
            return null;
        }

        return ReadCredential(config.SecretRef, CredentialKind.DatabasePassword,
            $"DB Explorer could not decrypt the saved database password for “{config.Name}”. Edit the connection, re-enter the password and save.");
    }

    public string? GetSshSecret(SshProfile profile)
    {
        var isKey = profile.AuthType == SshAuthType.PrivateKey;
        var field = isKey ? "key passphrase" : "password";
        return ReadCredential(profile.SecretRef, isKey ? CredentialKind.SshKeyPassphrase : CredentialKind.SshPassword,
            $"DB Explorer could not decrypt the saved SSH {field} for “{profile.Name}”. Open SSH Tunnel Profiles, select that profile, re-enter the {field} and choose Update Profile.");
    }

    private string? ReadCredential(string? secretRef, CredentialKind kind, string recoveryMessage)
    {
        try
        {
            return GetSecret(secretRef);
        }
        catch (CryptographicException ex)
        {
            throw new UnreadableCredentialException(kind, recoveryMessage, ex);
        }
    }

    public string? GetSecret(string? secretRef)
    {
        if (string.IsNullOrWhiteSpace(secretRef)) return null;
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT nonce, ciphertext FROM vault_secrets WHERE secret_id = $id;";
        cmd.Parameters.AddWithValue("$id", secretRef);
        using var reader = cmd.ExecuteReader();
        if (!reader.Read()) return null;
        var nonce = (byte[])reader[0];
        var cipher = (byte[])reader[1];
        return _vault.Decrypt(nonce, cipher);
    }

    public WorkspaceStateEnvelope GetWorkspaceState(BackupService backups)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT value_json FROM app_settings WHERE key = 'workspace_state';";
        return Parse(cmd.ExecuteScalar() as string) ?? Parse(backups.TryReadWorkspaceStateBackup())
            ?? new WorkspaceStateEnvelope(0, null, null);

        static WorkspaceStateEnvelope? Parse(string? json)
        {
            if (string.IsNullOrWhiteSpace(json)) return null;
            try
            {
                var envelope = JsonSerializer.Deserialize<WorkspaceStateEnvelope>(json, JsonSerializerOptions.Web);
                return envelope is { Revision: > 0, State: { TabsByProject: not null, ActiveTabIdByProject: not null } }
                    ? envelope : null;
            }
            catch (JsonException) { return null; }
        }
    }

    public (bool Conflict, WorkspaceStateEnvelope Envelope) SaveWorkspaceState(
        SaveWorkspaceStateRequest req, BackupService backups)
    {
        lock (_workspaceLock)
        {
            var current = GetWorkspaceState(backups);
            if (req.ExpectedRevision is long expected && expected != current.Revision) return (true, current);

            var now = DateTimeOffset.UtcNow;
            var next = new WorkspaceStateEnvelope(checked(current.Revision + 1), now, req.State);
            var json = JsonSerializer.Serialize(next, JsonSerializerOptions.Web);
            using var conn = Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                INSERT INTO app_settings (key, value_json, updated_at)
                VALUES ('workspace_state', $json, $ts)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;
                """;
            cmd.Parameters.AddWithValue("$json", json);
            cmd.Parameters.AddWithValue("$ts", now.ToString("O"));
            cmd.ExecuteNonQuery();

            backups.MirrorWorkspaceState(json);
            foreach (var (projectId, tabs) in req.State.TabsByProject)
            {
                var drafts = new Dictionary<string, string>();
                foreach (var tab in tabs)
                {
                    if (string.IsNullOrWhiteSpace(tab.Content)) continue;
                    if (!string.IsNullOrWhiteSpace(tab.FileId) && !tab.IsDirty) continue;
                    var key = !string.IsNullOrWhiteSpace(tab.FileId) ? tab.FileId :
                        !string.IsNullOrWhiteSpace(tab.ExternalHistoryKey) ? tab.ExternalHistoryKey :
                        !string.IsNullOrWhiteSpace(tab.ExternalPath) ? BackupService.ComputeExternalHistoryKey(tab.ExternalPath) :
                        tab.TabId;
                    drafts[key] = tab.Content;
                }
                backups.SyncProjectDrafts(projectId, drafts);
            }
            return (false, next);
        }
    }

    public AutosaveSnapshotResponse RecordAutosaveSnapshot(string projectId, string fileId, string content, int minIntervalSeconds = 30)
    {
        var bytes = Encoding.UTF8.GetBytes(content);
        var sha = Convert.ToHexStringLower(SHA256.HashData(bytes));
        using var conn = Open();
        using var transaction = conn.BeginTransaction();
        using var latest = conn.CreateCommand();
        latest.Transaction = transaction;
        latest.CommandText = """
            SELECT id, created_at, trigger, label, sha256 FROM file_history
            WHERE project_id = $pid AND file_id = $fid ORDER BY id DESC LIMIT 1;
            """;
        latest.Parameters.AddWithValue("$pid", projectId);
        latest.Parameters.AddWithValue("$fid", fileId);

        FileHistoryItem? coalesced = null;
        bool duplicate = false;
        using (var reader = latest.ExecuteReader())
        {
            if (reader.Read())
            {
                duplicate = reader.GetString(4) == sha;
                var created = DateTimeOffset.Parse(reader.GetString(1));
                if (reader.GetString(2) == "autosave" && reader.IsDBNull(3)
                    && (DateTimeOffset.UtcNow - created).TotalSeconds < Math.Clamp(minIntervalSeconds, 1, 3600))
                    coalesced = new FileHistoryItem(reader.GetInt64(0), projectId, fileId, created, "autosave", null, sha, bytes.Length);
            }
        }

        if (duplicate)
        {
            transaction.Commit();
            return new AutosaveSnapshotResponse(false);
        }

        if (coalesced is not null)
        {
            // Keep the original timestamp so continuous typing still creates periodic snapshots.
            using var update = conn.CreateCommand();
            update.Transaction = transaction;
            update.CommandText = "UPDATE file_history SET sha256 = $sha, size_bytes = $size, content_gzip = $blob WHERE id = $id;";
            update.Parameters.AddWithValue("$sha", sha);
            update.Parameters.AddWithValue("$size", bytes.Length);
            update.Parameters.AddWithValue("$blob", Compress(bytes));
            update.Parameters.AddWithValue("$id", coalesced.Id);
            update.ExecuteNonQuery();
        }
        var item = coalesced ?? InsertSnapshot(conn, transaction, projectId, fileId, bytes, sha, "autosave", null);
        transaction.Commit();
        return new AutosaveSnapshotResponse(true, item);
    }

    public void MigrateFileHistoryAndRuns(string projectId, string sourceFileId, string targetFileId)
    {
        using var conn = Open();
        using var transaction = conn.BeginTransaction();
        using var cmd = conn.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = """
            UPDATE file_history SET file_id = $target WHERE project_id = $pid AND file_id = $source;
            UPDATE query_runs SET file_id = $target WHERE project_id = $pid AND file_id = $source;
            """;
        cmd.Parameters.AddWithValue("$target", targetFileId);
        cmd.Parameters.AddWithValue("$pid", projectId);
        cmd.Parameters.AddWithValue("$source", sourceFileId);
        cmd.ExecuteNonQuery();
        transaction.Commit();
    }

    public DraftRevertResponse RevertDraftSnapshot(string projectId, string fileId, long historyId, string? currentBufferContent)
    {
        var detail = GetFileHistoryDetail(historyId)
            ?? throw new KeyNotFoundException($"History snapshot '{historyId}' not found.");
        if (detail.Meta.ProjectId != projectId || detail.Meta.FileId != fileId)
            throw new InvalidOperationException("History snapshot does not belong to the requested draft.");

        if (currentBufferContent is not null)
            RecordFileSnapshot(projectId, fileId, currentBufferContent, "pre_revert", $"Before revert to #{historyId}");
        RecordFileSnapshot(projectId, fileId, detail.Content, "revert", $"Reverted to snapshot #{historyId}");
        return new DraftRevertResponse(detail.Content, historyId);
    }

    public FileHistoryItem? RecordFileSnapshot(string projectId, string fileId, string content, string trigger, string? label = null)
    {
        var bytes = Encoding.UTF8.GetBytes(content);
        var sha = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

        using var conn = Open();
        using var transaction = conn.BeginTransaction();

        // Deduplicate against latest snapshot unless an explicit label was provided,
        // or unless recording an explicit non-autosave revision on top of an unnamed autosave
        // (so subsequent autosaves cannot mutate the explicitly saved revision).
        if (string.IsNullOrWhiteSpace(label))
        {
            using var latestCmd = conn.CreateCommand();
            latestCmd.Transaction = transaction;
            latestCmd.CommandText = """
                SELECT sha256, trigger, label FROM file_history
                WHERE project_id = $pid AND file_id = $fid
                ORDER BY id DESC LIMIT 1;
                """;
            latestCmd.Parameters.AddWithValue("$pid", projectId);
            latestCmd.Parameters.AddWithValue("$fid", fileId);
            using var reader = latestCmd.ExecuteReader();
            if (reader.Read())
            {
                var latestSha = reader.GetString(0);
                var latestTrigger = reader.GetString(1);
                var latestIsMutableAutosave =
                    string.Equals(latestTrigger, "autosave", StringComparison.OrdinalIgnoreCase) && reader.IsDBNull(2);
                var isExplicitNonAutosave = !string.Equals(trigger, "autosave", StringComparison.OrdinalIgnoreCase);
                if (latestSha == sha && !(latestIsMutableAutosave && isExplicitNonAutosave))
                {
                    transaction.Commit();
                    return null;
                }
            }
        }

        var item = InsertSnapshot(conn, transaction, projectId, fileId, bytes, sha, trigger, label);
        transaction.Commit();
        return item;
    }

    private static FileHistoryItem InsertSnapshot(SqliteConnection conn, SqliteTransaction? transaction,
        string projectId, string fileId, byte[] bytes, string sha, string trigger, string? label)
    {
        var compressed = Compress(bytes);
        var now = DateTimeOffset.UtcNow;

        using var insert = conn.CreateCommand();
        insert.Transaction = transaction;
        insert.CommandText = """
            INSERT INTO file_history (project_id, file_id, created_at, trigger, label, sha256, size_bytes, content_gzip)
            VALUES ($pid, $fid, $ts, $trigger, $label, $sha, $size, $blob);
            SELECT last_insert_rowid();
            """;
        insert.Parameters.AddWithValue("$pid", projectId);
        insert.Parameters.AddWithValue("$fid", fileId);
        insert.Parameters.AddWithValue("$ts", now.ToString("O"));
        insert.Parameters.AddWithValue("$trigger", trigger);
        insert.Parameters.AddWithValue("$label", (object?)label ?? DBNull.Value);
        insert.Parameters.AddWithValue("$sha", sha);
        insert.Parameters.AddWithValue("$size", bytes.Length);
        insert.Parameters.AddWithValue("$blob", compressed);

        var id = Convert.ToInt64(insert.ExecuteScalar());
        return new FileHistoryItem(id, projectId, fileId, now, trigger, label, sha, bytes.Length);
    }

    public List<FileHistoryItem> ListFileHistory(string projectId, string fileId, int limit = 100)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT id, project_id, file_id, created_at, trigger, label, sha256, size_bytes
            FROM file_history
            WHERE project_id = $pid AND file_id = $fid
            ORDER BY id DESC
            LIMIT $limit;
            """;
        cmd.Parameters.AddWithValue("$pid", projectId);
        cmd.Parameters.AddWithValue("$fid", fileId);
        cmd.Parameters.AddWithValue("$limit", limit);

        var items = new List<FileHistoryItem>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            items.Add(new FileHistoryItem(
                reader.GetInt64(0),
                reader.GetString(1),
                reader.GetString(2),
                DateTimeOffset.Parse(reader.GetString(3)),
                reader.GetString(4),
                reader.IsDBNull(5) ? null : reader.GetString(5),
                reader.GetString(6),
                reader.GetInt32(7)
            ));
        }
        return items;
    }

    public PruneHistoryResponse PruneFileHistory(string projectId, string fileId, int keepAutoSnapshots = 50)
    {
        var keep = Math.Clamp(keepAutoSnapshots, 1, 5000);
        using var conn = Open();

        // Keep all manual checkpoints plus the most recent `keep` automatic snapshots
        using var delCmd = conn.CreateCommand();
        delCmd.CommandText = """
            DELETE FROM file_history
            WHERE project_id = $pid
              AND file_id = $fid
              AND trigger <> 'checkpoint'
              AND id NOT IN (
                  SELECT id FROM file_history
                  WHERE project_id = $pid AND file_id = $fid AND trigger <> 'checkpoint'
                  ORDER BY id DESC
                  LIMIT $keep
              );
            """;
        delCmd.Parameters.AddWithValue("$pid", projectId);
        delCmd.Parameters.AddWithValue("$fid", fileId);
        delCmd.Parameters.AddWithValue("$keep", keep);
        var deleted = delCmd.ExecuteNonQuery();

        using var countCmd = conn.CreateCommand();
        countCmd.CommandText = "SELECT COUNT(*) FROM file_history WHERE project_id = $pid AND file_id = $fid;";
        countCmd.Parameters.AddWithValue("$pid", projectId);
        countCmd.Parameters.AddWithValue("$fid", fileId);
        var remaining = Convert.ToInt32(countCmd.ExecuteScalar());

        return new PruneHistoryResponse(deleted, remaining);
    }

    private sealed record StoredAiSettingsRecord(
        string Provider,
        string? BaseUrl,
        string? Model,
        string? ApiKeySecretRef,
        string? BoundOrigin = null
    );

    public static string? NormalizeOrigin(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return null;
        return Uri.TryCreate(url.Trim(), UriKind.Absolute, out var uri)
            ? uri.GetLeftPart(UriPartial.Authority).ToLowerInvariant()
            : null;
    }

    public static string NormalizeProvider(string? provider)
    {
        var p = string.IsNullOrWhiteSpace(provider) ? "openai" : provider.Trim().ToLowerInvariant();
        return p == "ollama" ? "custom" : p;
    }

    public static string DefaultBaseUrlForProvider(string provider) => provider.Trim().ToLowerInvariant() switch
    {
        "anthropic" => "https://api.anthropic.com/v1",
        "gemini" => "https://generativelanguage.googleapis.com/v1beta",
        "openrouter" => "https://openrouter.ai/api/v1",
        "ollama" => "http://localhost:11434/v1",
        "custom" => string.Empty,
        _ => "https://api.openai.com/v1"
    };

    public (AiSettingsResponse Public, string? DecryptedApiKey) GetAiSettingsWithKey()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT value_json FROM app_settings WHERE key = 'ai_settings';";
        var json = cmd.ExecuteScalar() as string;
        if (string.IsNullOrWhiteSpace(json))
        {
            var defaultOrigin = NormalizeOrigin(DefaultBaseUrlForProvider("openai"));
            return (new AiSettingsResponse("openai", "https://api.openai.com/v1", null, false, defaultOrigin), null);
        }

        var stored = JsonSerializer.Deserialize<StoredAiSettingsRecord>(json);
        if (stored is null)
        {
            var defaultOrigin = NormalizeOrigin(DefaultBaseUrlForProvider("openai"));
            return (new AiSettingsResponse("openai", "https://api.openai.com/v1", null, false, defaultOrigin), null);
        }

        var normalizedProvider = NormalizeProvider(stored.Provider);
        var effectiveBaseUrl = string.IsNullOrWhiteSpace(stored.BaseUrl) &&
                               stored.Provider.Equals("ollama", StringComparison.OrdinalIgnoreCase)
            ? DefaultBaseUrlForProvider("ollama")
            : stored.BaseUrl;
        var effectiveOrigin = stored.BoundOrigin ?? NormalizeOrigin(effectiveBaseUrl ?? DefaultBaseUrlForProvider(stored.Provider));
        string? key = null;
        var unreadable = false;
        try
        {
            key = GetSecret(stored.ApiKeySecretRef);
        }
        catch (CryptographicException)
        {
            unreadable = true;
        }
        return (
            new AiSettingsResponse(normalizedProvider, effectiveBaseUrl, stored.Model, unreadable || !string.IsNullOrWhiteSpace(key), effectiveOrigin, unreadable),
            key
        );
    }

    public AiSettingsResponse SaveAiSettings(UpdateAiSettingsRequest req)
    {
        using var conn = Open();
        StoredAiSettingsRecord? existing = null;

        using (var readCmd = conn.CreateCommand())
        {
            readCmd.CommandText = "SELECT value_json FROM app_settings WHERE key = 'ai_settings';";
            var existingJson = readCmd.ExecuteScalar() as string;
            if (!string.IsNullOrWhiteSpace(existingJson))
            {
                existing = JsonSerializer.Deserialize<StoredAiSettingsRecord>(existingJson);
            }
        }

        var rawNextProvider = string.IsNullOrWhiteSpace(req.Provider) ? "openai" : req.Provider.Trim().ToLowerInvariant();
        var nextProvider = NormalizeProvider(rawNextProvider);
        var nextBaseUrl = string.IsNullOrWhiteSpace(req.BaseUrl)
            ? (rawNextProvider == "ollama" ? DefaultBaseUrlForProvider("ollama") : null)
            : req.BaseUrl.Trim();
        var nextOrigin = NormalizeOrigin(nextBaseUrl ?? DefaultBaseUrlForProvider(rawNextProvider));
        var existingProvider = existing is null ? null : NormalizeProvider(existing.Provider);
        var existingOrigin = existing is null
            ? null
            : existing.BoundOrigin ?? NormalizeOrigin(existing.BaseUrl ?? DefaultBaseUrlForProvider(existing.Provider));

        var destinationChanged = existing is not null && (
            !string.Equals(existingProvider, nextProvider, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(existingOrigin, nextOrigin, StringComparison.OrdinalIgnoreCase)
        );

        string? nextSecretRef = existing?.ApiKeySecretRef;
        if (req.ClearApiKey)
        {
            DeleteSecret(existing?.ApiKeySecretRef);
            nextSecretRef = null;
        }
        else if (!string.IsNullOrWhiteSpace(req.ApiKey))
        {
            // Store the newly provided key bound to the new provider + origin
            if (destinationChanged)
            {
                DeleteSecret(existing?.ApiKeySecretRef);
                nextSecretRef = SaveSecret(null, req.ApiKey.Trim());
            }
            else
            {
                nextSecretRef = SaveSecret(existing?.ApiKeySecretRef, req.ApiKey.Trim());
            }
        }
        else if (destinationChanged)
        {
            // Never carry an existing secret across a provider or endpoint origin change
            DeleteSecret(existing?.ApiKeySecretRef);
            nextSecretRef = null;
        }

        var record = new StoredAiSettingsRecord(
            nextProvider,
            nextBaseUrl,
            string.IsNullOrWhiteSpace(req.Model) ? null : req.Model.Trim(),
            nextSecretRef,
            nextOrigin
        );

        using var writeCmd = conn.CreateCommand();
        writeCmd.CommandText = """
            INSERT INTO app_settings (key, value_json, updated_at)
            VALUES ('ai_settings', $json, $ts)
            ON CONFLICT(key) DO UPDATE SET
                value_json = excluded.value_json,
                updated_at = excluded.updated_at;
            """;
        writeCmd.Parameters.AddWithValue("$json", JsonSerializer.Serialize(record));
        writeCmd.Parameters.AddWithValue("$ts", DateTimeOffset.UtcNow.ToString("O"));
        writeCmd.ExecuteNonQuery();

        return GetAiSettingsWithKey().Public;
    }

    public FileHistoryDetail? GetFileHistoryDetail(long historyId)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT id, project_id, file_id, created_at, trigger, label, sha256, size_bytes, content_gzip
            FROM file_history
            WHERE id = $id;
            """;
        cmd.Parameters.AddWithValue("$id", historyId);

        using var reader = cmd.ExecuteReader();
        if (!reader.Read()) return null;

        var meta = new FileHistoryItem(
            reader.GetInt64(0),
            reader.GetString(1),
            reader.GetString(2),
            DateTimeOffset.Parse(reader.GetString(3)),
            reader.GetString(4),
            reader.IsDBNull(5) ? null : reader.GetString(5),
            reader.GetString(6),
            reader.GetInt32(7)
        );
        var content = Encoding.UTF8.GetString(Decompress((byte[])reader[8]));
        return new FileHistoryDetail(meta, content);
    }

    public void SaveSchemaCache(DatabaseSchemaResponse schema, string? databaseOverride = null)
    {
        var cacheKey = BuildSchemaCacheKey(schema.ConnectionId, databaseOverride ?? schema.DatabaseName);
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO schema_cache (connection_id, kind, database_name, refreshed_at, payload_json)
            VALUES ($cid, $kind, $db, $ts, $json)
            ON CONFLICT(connection_id) DO UPDATE SET
                kind = excluded.kind,
                database_name = excluded.database_name,
                refreshed_at = excluded.refreshed_at,
                payload_json = excluded.payload_json;
            """;
        cmd.Parameters.AddWithValue("$cid", cacheKey);
        cmd.Parameters.AddWithValue("$kind", schema.Kind.ToString());
        cmd.Parameters.AddWithValue("$db", schema.DatabaseName);
        cmd.Parameters.AddWithValue("$ts", schema.RefreshedAt.ToString("O"));
        cmd.Parameters.AddWithValue("$json", JsonSerializer.Serialize(schema));
        cmd.ExecuteNonQuery();
    }

    public DatabaseSchemaResponse? GetCachedSchema(string connectionId, string? effectiveDatabase = null)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT payload_json FROM schema_cache WHERE connection_id = $cid;";
        cmd.Parameters.AddWithValue("$cid", BuildSchemaCacheKey(connectionId, effectiveDatabase));

        var json = cmd.ExecuteScalar() as string;
        return json is null ? null : JsonSerializer.Deserialize<DatabaseSchemaResponse>(json);
    }

    public void RemoveCachedSchema(string connectionId, string? effectiveDatabase)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM schema_cache WHERE connection_id = $cid;";
        cmd.Parameters.AddWithValue("$cid", BuildSchemaCacheKey(connectionId, effectiveDatabase));
        cmd.ExecuteNonQuery();
    }

    private static string BuildSchemaCacheKey(string connectionId, string? databaseName)
        // Schema snapshots created before relation metadata was available need a fresh catalog read.
        => $"v2::{connectionId}::{databaseName ?? string.Empty}";

    public void RecordQueryRun(string queryId, string projectId, string connectionId, string? databaseName, string? fileId, string sql, long durationMs, int rowCount, string? error)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO query_runs (id, project_id, connection_id, database_name, file_id, sql_text, started_at, duration_ms, row_count, error)
            VALUES ($id, $pid, $cid, $db, $fid, $sql, $ts, $dur, $rows, $err);
            """;
        cmd.Parameters.AddWithValue("$id", queryId);
        cmd.Parameters.AddWithValue("$pid", projectId);
        cmd.Parameters.AddWithValue("$cid", connectionId);
        cmd.Parameters.AddWithValue("$db", (object?)databaseName ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$fid", (object?)fileId ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$sql", sql);
        cmd.Parameters.AddWithValue("$ts", DateTimeOffset.UtcNow.ToString("O"));
        cmd.Parameters.AddWithValue("$dur", durationMs);
        cmd.Parameters.AddWithValue("$rows", rowCount);
        cmd.Parameters.AddWithValue("$err", (object?)error ?? DBNull.Value);
        cmd.ExecuteNonQuery();
    }

    public List<QueryRunItem> ListQueryRuns(string projectId, int limit = 100)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT id, project_id, connection_id, database_name, file_id, sql_text, started_at, duration_ms, row_count, error
            FROM query_runs
            WHERE project_id = $pid
            ORDER BY started_at DESC
            LIMIT $limit;
            """;
        cmd.Parameters.AddWithValue("$pid", projectId);
        cmd.Parameters.AddWithValue("$limit", Math.Clamp(limit, 1, 500));

        var list = new List<QueryRunItem>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            list.Add(new QueryRunItem(
                reader.GetString(0),
                reader.GetString(1),
                reader.GetString(2),
                reader.IsDBNull(3) ? null : reader.GetString(3),
                reader.IsDBNull(4) ? null : reader.GetString(4),
                reader.GetString(5),
                DateTimeOffset.Parse(reader.GetString(6)),
                reader.GetInt64(7),
                reader.GetInt32(8),
                reader.IsDBNull(9) ? null : reader.GetString(9)
            ));
        }
        return list;
    }

    private static byte[] Compress(byte[] input)
    {
        using var output = new MemoryStream();
        using (var gzip = new GZipStream(output, CompressionLevel.Fastest, leaveOpen: true))
        {
            gzip.Write(input, 0, input.Length);
        }
        return output.ToArray();
    }

    private static byte[] Decompress(byte[] compressed)
    {
        using var input = new MemoryStream(compressed);
        using var gzip = new GZipStream(input, CompressionMode.Decompress);
        using var output = new MemoryStream();
        gzip.CopyTo(output);
        return output.ToArray();
    }
}
