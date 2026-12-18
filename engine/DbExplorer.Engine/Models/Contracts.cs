using System.Text.Json.Serialization;

namespace DbExplorer.Engine.Models;

[JsonConverter(typeof(JsonStringEnumConverter))]
public enum DatabaseKind
{
    Sqlite,
    SqlServer,
    Postgres,
    MySql,
    Firebird
}

[JsonConverter(typeof(JsonStringEnumConverter))]
public enum SqlServerAuthMode
{
    SqlLogin,
    WindowsIntegrated,
    AzureActiveDirectoryInteractive,
    AzureActiveDirectoryDefault
}

[JsonConverter(typeof(JsonStringEnumConverter))]
public enum SshAuthType
{
    PrivateKey,
    Password
}

[JsonConverter(typeof(JsonStringEnumConverter))]
public enum AiExposureMode
{
    SchemaOnly,
    SchemaAndDiagnostics,
    ReadOnlySampling
}

public sealed record SshProfile
{
    public required string Id { get; init; }
    public required string Name { get; init; }
    public required string Host { get; init; }
    public int Port { get; init; } = 22;
    public required string Username { get; init; }
    public SshAuthType AuthType { get; init; } = SshAuthType.PrivateKey;
    public string? PrivateKeyPath { get; init; }
    public string? SecretRef { get; init; }
}

[JsonConverter(typeof(JsonStringEnumConverter))]
public enum ConnectionEnvironment { Unspecified, Development, Test, Staging, Production }

public sealed record ConnectionConfig
{
    public required string Id { get; init; }
    public required string Name { get; init; }
    public required DatabaseKind Kind { get; init; }
    public ConnectionEnvironment Environment { get; init; }
    public bool ReadOnly { get; init; }
    public string? Host { get; init; }
    public int? Port { get; init; }
    public string? Database { get; init; }
    public string? FilePath { get; init; }
    public string? Username { get; init; }
    public string? SecretRef { get; init; }
    public SqlServerAuthMode SqlServerAuthMode { get; init; } = SqlServerAuthMode.SqlLogin;
    public bool Encrypt { get; init; } = true;
    public bool TrustServerCertificate { get; init; } = true;
    public string? SshProfileId { get; init; }
    public string? AdditionalParameters { get; init; }
    /// <summary>
    /// Optional list of database names to display in the explorer for multi-database servers.
    /// Null means show all databases (default).
    /// </summary>
    public List<string>? VisibleDatabases { get; init; }
}

public sealed record SqlFileEntry
{
    public required string Id { get; init; }
    public required string DisplayName { get; init; }
    public required string RelativePath { get; init; }
    public string? Folder { get; init; }
    public string? Description { get; init; }
    public List<string> Tags { get; init; } = [];
    public string? DefaultConnectionId { get; init; }
    public string? DefaultDatabase { get; init; }
    public DateTimeOffset UpdatedAt { get; init; } = DateTimeOffset.UtcNow;
}

public sealed record ProjectManifest
{
    public required string Id { get; init; }
    public required string Name { get; init; }
    public required string RootPath { get; init; }
    public List<SqlFileEntry> Files { get; init; } = [];
    public List<ConnectionConfig> Connections { get; init; } = [];
    public List<SshProfile> SshProfiles { get; init; } = [];
}

public sealed record PersistedLayoutState(
    bool ShowLeftSidebar, bool ShowBottomPanel, bool ShowAiPanel, bool ShowEditorToolbar,
    int SidebarWidth, int AiWidth, int EditorHeight
);

public sealed record PersistedPreferencesState(
    string? SqlFilesViewMode = null,
    string? AppearanceMode = null,
    string? ColorTheme = null,
    int? EditorFontSize = null,
    bool? EditorWordWrap = null,
    bool? EditorMinimap = null,
    bool? TablesCollapsedByDefault = null,
    int? GridPageSize = null,
    string? AiExposureMode = null,
    Dictionary<string, string>? Keybindings = null
);

public sealed record PersistedEditorTab(
    string TabId, string? FileId, string? ExternalPath, string? ExternalHistoryKey, string Title,
    string? RelativePath, string? Content, string? SavedContent, bool IsDirty, bool IsPinned,
    string? ConnectionId, string? Database, List<int>? SelectedStatementIndices = null,
    List<string>? HistoryQueryIds = null, string? HistoryScope = null, string? BottomTab = null
);

public sealed record WorkspaceStateSnapshot(
    int Version,
    string? ActiveProjectId,
    PersistedLayoutState? Layout,
    PersistedPreferencesState? Preferences,
    Dictionary<string, List<PersistedEditorTab>> TabsByProject,
    Dictionary<string, string?> ActiveTabIdByProject
);

public sealed record WorkspaceStateEnvelope(long Revision, DateTimeOffset? UpdatedAt, WorkspaceStateSnapshot? State);
public sealed record SaveWorkspaceStateRequest(WorkspaceStateSnapshot State, long? ExpectedRevision = null, long? ClientSequence = null);
public sealed record AutosaveSnapshotRequest(string Content, int MinIntervalSeconds = 30);
public sealed record AutosaveSnapshotResponse(bool Recorded, FileHistoryItem? Item = null);
public sealed record DraftRevertResponse(string Content, long HistoryId);

public sealed record CreateProjectRequest(string Name, string RootPath, bool SeedSample = false);
public sealed record UpdateProjectRequest(string Name);
public sealed record CreateSqlFileRequest(
    string DisplayName,
    string? RelativePath = null,
    string? InitialContent = null,
    string? DefaultConnectionId = null,
    string? DefaultDatabase = null,
    string? Folder = null,
    List<string>? Tags = null,
    string? SourceHistoryFileId = null
);
public sealed record UpdateSqlFileRequest(
    string Content,
    string? DisplayName = null,
    string? DefaultConnectionId = null,
    string? DefaultDatabase = null,
    string Trigger = "save",
    string? Label = null
);
public sealed record UpdateSqlFileMetaRequest(
    string? DisplayName = null,
    string? Folder = null,
    string? Description = null,
    List<string>? Tags = null,
    string? DefaultConnectionId = null,
    string? DefaultDatabase = null
);
public sealed record UpsertConnectionRequest(ConnectionConfig Connection, string? Password = null, bool ClearPassword = false);
public sealed record UpsertSshProfileRequest(SshProfile Profile, string? Secret = null, bool ClearSecret = false);
public sealed record DatabaseListResponse(string ConnectionId, DatabaseKind Kind, List<string> Databases);
public sealed record SshTestResponse(bool Success, string Message, long LatencyMs);

public sealed record SqlFileContentResponse(SqlFileEntry File, string Content, bool RecoveredFromBackup = false);

public sealed record FileHistoryItem(
    long Id,
    string ProjectId,
    string FileId,
    DateTimeOffset CreatedAt,
    string Trigger,
    string? Label,
    string Sha256,
    int SizeBytes
);

public sealed record FileHistoryDetail(
    FileHistoryItem Meta,
    string Content
);

public sealed record SchemaColumnInfo(
    string Name,
    string DataType,
    bool IsNullable,
    bool IsPrimaryKey,
    bool IsAutoIncrement,
    string? DefaultValue
);

public sealed record SchemaForeignKeyInfo(
    string Name,
    string ColumnName,
    string ReferencedSchema,
    string ReferencedTable,
    string ReferencedColumn
);

public sealed record SchemaTableInfo(
    string Schema,
    string Name,
    string ObjectType, // TABLE | VIEW
    List<SchemaColumnInfo> Columns,
    List<SchemaForeignKeyInfo> ForeignKeys,
    bool HasRowId = true
);

public sealed record DatabaseSchemaResponse(
    string ConnectionId,
    DatabaseKind Kind,
    string DatabaseName,
    DateTimeOffset RefreshedAt,
    List<SchemaTableInfo> Objects
);

public sealed record ResultColumnInfo(
    int Ordinal,
    string Name,
    string DataTypeName,
    string? BaseSchemaName,
    string? BaseTableName,
    string? BaseColumnName,
    bool IsKey,
    bool IsUnique,
    bool IsReadOnly,
    bool IsAutoIncrement,
    bool AllowDbNull
);

public sealed record EditabilityReport(
    bool Editable,
    string? Reason,
    string? TargetSchema,
    string? TargetTable,
    List<string> KeyColumns,
    List<string> EditableColumns
);

public sealed record SessionStatus(
    string SessionId,
    string ProjectId,
    string ConnectionId,
    DatabaseKind Kind,
    string? Database,
    bool IsOpen,
    bool InTransaction,
    bool TransactionAborted,
    bool AutoCommit,
    int TransactionDepth,
    string? ServerVersion = null
);

public sealed record SessionTransactionRequest(
    string ProjectId,
    string ConnectionId,
    string Action, // begin | commit | rollback | set_autocommit
    string? Database = null,
    bool? AutoCommit = null
);

public sealed record SessionTransactionResponse(
    SessionStatus Session,
    string? Error = null
);

public sealed record ResultFilter(string Column, string Operator, string? Value = null, string? ValueType = null);

public sealed record ExecuteQueryRequest(
    string ProjectId,
    string ConnectionId,
    string Sql,
    string? FileId = null,
    int MaxRows = 1000,
    string? Database = null,
    string? QueryId = null,
    int Page = 1,
    int? PageSize = null,
    string? SortColumn = null,
    string? SortDirection = null,
    string? SessionId = null,
    List<ResultFilter>? Filters = null,
    string? HistoryFileId = null
);

public sealed record QueryResultSet(
    int Index,
    string Label,
    List<ResultColumnInfo> Columns,
    List<object?[]> Rows,
    int RowsAffected,
    bool Truncated,
    EditabilityReport Editability
);

public sealed record ExecuteQueryResponse(
    string QueryId,
    List<ResultColumnInfo> Columns,
    List<object?[]> Rows,
    int RowsAffected,
    long DurationMs,
    bool Truncated,
    EditabilityReport Editability,
    string? Error = null,
    List<QueryResultSet>? ResultSets = null,
    bool SafeToRefresh = false,
    int Page = 1,
    int PageSize = 100,
    bool HasMore = false,
    string? SortColumn = null,
    string? SortDirection = null,
    bool CanPageAndSort = false,
    CredentialKind? UnreadableCredential = null,
    SessionStatus? Session = null,
    AzureFirewallOffer? AzureFirewall = null,
    bool CanFilter = false
);

public enum CredentialKind { DatabasePassword, SshPassword, SshKeyPassphrase, AiApiKey }

public sealed record QueryRunItem(
    string Id,
    string ProjectId,
    string ConnectionId,
    string? DatabaseName,
    string? FileId,
    string SqlText,
    DateTimeOffset StartedAt,
    long DurationMs,
    int RowCount,
    string? Error
);

public sealed record GridRowUpdate(
    Dictionary<string, object?> KeyValues,
    Dictionary<string, object?> ChangedValues
);

public sealed record GridChangesetRequest(
    string ProjectId,
    string ConnectionId,
    string? TargetSchema,
    string TargetTable,
    List<string> KeyColumns,
    List<GridRowUpdate> Updates,
    List<Dictionary<string, object?>> Inserts,
    List<Dictionary<string, object?>> Deletes,
    string? Database = null,
    string? SessionId = null,
    Dictionary<string, string>? ColumnTypes = null
);

public sealed record GeneratedStatement(string Sql, Dictionary<string, object?> Parameters);

public sealed record GridApplyResponse(
    bool Applied,
    int AffectedRows,
    List<GeneratedStatement> Statements,
    string? Error = null,
    SessionStatus? Session = null
);

public sealed record AiChatMessage(string Role, string Content);

public sealed record AiChatRequest(
    string ProjectId,
    string? ConnectionId,
    string? ActiveSql,
    string? LastError,
    AiExposureMode ExposureMode,
    List<AiChatMessage> Messages,
    AiProviderSettings? ProviderSettings = null,
    string? Database = null
);

public sealed record AiProviderSettings(
    string Provider, // openai | anthropic | gemini | openrouter | custom
    string? BaseUrl,
    string? Model,
    string? ApiKey
);

public sealed record AiSettingsResponse(
    string Provider,
    string? BaseUrl,
    string? Model,
    bool HasApiKey,
    string? BoundOrigin = null,
    bool ApiKeyUnreadable = false
);

public sealed record UpdateAiSettingsRequest(
    string Provider,
    string? BaseUrl,
    string? Model,
    string? ApiKey = null,
    bool ClearApiKey = false
);

public sealed record AiToolTrace(
    string ToolName,
    string ArgumentsSummary,
    string ResultSummary
);

public sealed record AiSamplingApprovalRequest(
    string ApprovalId,
    string Sql,
    string Reason,
    string ConnectionId,
    string? Database,
    string TargetSummary
);

public sealed record AiApprovalDecisionRequest(bool Approved);

public sealed record AiApprovalResultResponse(
    string ApprovalId,
    bool Approved,
    List<string>? Columns = null,
    List<object?[]>? Rows = null,
    string? Error = null
);

public sealed record AiChatResponse(
    string Reply,
    string? SuggestedSql,
    List<string> ContextUsed,
    AiExposureMode ExposureMode,
    bool UsedLocalFallback,
    List<AiToolTrace>? ToolTraces = null,
    AiSamplingApprovalRequest? PendingApproval = null,
    List<AiSamplingApprovalRequest>? PendingApprovals = null
);

public sealed record CreateCheckpointRequest(string Content, string Label);
public sealed record RevertSqlFileRequest(string? CurrentBufferContent = null);
public sealed record PruneHistoryResponse(int DeletedCount, int RemainingCount);

public sealed record AzureFirewallOffer(string Ticket, string IpAddress, string Server, string Subscription);
public sealed record AddAzureFirewallRequest(string Ticket);
public sealed record ConnectionTestResponse(bool Success, string Message, long LatencyMs, string? ServerVersion = null, AzureFirewallOffer? AzureFirewall = null);

public sealed record ExternalSqlFileInspectRequest(string FilePath);
public sealed record ExternalSqlFileInspectResponse(
    string AbsolutePath,
    string FileName,
    string Content,
    bool IsInProject,
    string? ExistingFileId = null,
    string? RelativePath = null,
    string? HistoryKey = null
);
public sealed record RegisterProjectFileRequest(string FilePath, string? DisplayName = null);
public sealed record SaveExternalSqlFileRequest(string FilePath, string Content, string? ProjectId = null);

public sealed record AiModelsRequest(string Provider, string? BaseUrl = null, string? ApiKey = null);
public sealed record AiModelInfo(string Id, string? Name, string Source);
public sealed record AiModelsResponse(string Provider, string Source, List<AiModelInfo> Models, string? Warning = null);

public sealed record AiTestRequest(
    string Provider,
    string? BaseUrl = null,
    string? Model = null,
    string? ApiKey = null
);

public sealed record AiTestResponse(
    bool Success,
    string Message,
    long LatencyMs,
    string? ReplyPreview = null,
    string? Provider = null,
    string? Model = null
);
