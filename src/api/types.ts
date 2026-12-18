export type ConnectionEnvironment = 'Unspecified' | 'Development' | 'Test' | 'Staging' | 'Production';

export type DatabaseKind = 'Sqlite' | 'SqlServer' | 'Postgres' | 'MySql' | 'Firebird';

export type SqlServerAuthMode =
  | 'SqlLogin'
  | 'WindowsIntegrated'
  | 'AzureActiveDirectoryInteractive'
  | 'AzureActiveDirectoryDefault';

export type SshAuthType = 'PrivateKey' | 'Password';

export type AiExposureMode = 'SchemaOnly' | 'SchemaAndDiagnostics' | 'ReadOnlySampling';

export interface SshProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: SshAuthType;
  privateKeyPath?: string | null;
  secretRef?: string | null;
}

export interface ConnectionConfig {
  id: string;
  name: string;
  kind: DatabaseKind;
  environment?: ConnectionEnvironment;
  readOnly?: boolean;
  host?: string | null;
  port?: number | null;
  database?: string | null;
  filePath?: string | null;
  username?: string | null;
  secretRef?: string | null;
  sqlServerAuthMode?: SqlServerAuthMode;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  sshProfileId?: string | null;
  additionalParameters?: string | null;
  visibleDatabases?: string[] | null;
}

export interface SqlFileEntry {
  id: string;
  displayName: string;
  relativePath: string;
  folder?: string | null;
  description?: string | null;
  tags: string[];
  defaultConnectionId?: string | null;
  defaultDatabase?: string | null;
  updatedAt: string;
}

export interface ProjectManifest {
  id: string;
  name: string;
  rootPath: string;
  files: SqlFileEntry[];
  connections: ConnectionConfig[];
  sshProfiles: SshProfile[];
}

export interface PersistedLayoutState {
  showLeftSidebar: boolean;
  showBottomPanel: boolean;
  showAiPanel: boolean;
  showEditorToolbar: boolean;
  sidebarWidth: number;
  aiWidth: number;
  editorHeight: number;
}

export interface PersistedPreferencesState {
  sqlFilesViewMode?: 'list' | 'tree';
  appearanceMode?: 'system' | 'dark' | 'light';
  colorTheme?: string;
  editorFontSize?: number;
  editorWordWrap?: boolean;
  editorMinimap?: boolean;
  tablesCollapsedByDefault?: boolean;
  gridPageSize?: number;
  aiExposureMode?: AiExposureMode;
  keybindings?: Record<string, string>;
}

export interface PersistedEditorTab {
  tabId: string;
  fileId: string | null;
  externalPath?: string | null;
  externalHistoryKey?: string | null;
  title: string;
  relativePath?: string | null;
  content?: string | null;
  savedContent?: string | null;
  isDirty: boolean;
  isPinned?: boolean;
  connectionId: string | null;
  database: string | null;
  selectedStatementIndices?: number[];
  historyQueryIds?: string[];
  historyScope?: 'tab' | 'all';
  bottomTab?: 'results' | 'plan' | 'history';
}

export interface WorkspaceStateSnapshot {
  version: number;
  activeProjectId: string | null;
  layout?: PersistedLayoutState | null;
  preferences?: PersistedPreferencesState | null;
  tabsByProject: Record<string, PersistedEditorTab[]>;
  activeTabIdByProject: Record<string, string | null>;
}

export interface WorkspaceStateEnvelope {
  revision: number;
  updatedAt: string | null;
  state: WorkspaceStateSnapshot | null;
}

export interface SqlFileContentResponse {
  recoveredFromBackup?: boolean;
  file: SqlFileEntry;
  content: string;
}

export interface FileHistoryItem {
  id: number;
  projectId: string;
  fileId: string;
  createdAt: string;
  trigger: string;
  label?: string | null;
  sha256: string;
  sizeBytes: number;
}

export interface FileHistoryDetail {
  meta: FileHistoryItem;
  content: string;
}

export interface SchemaColumnInfo {
  name: string;
  dataType: string;
  isNullable: boolean;
  isPrimaryKey: boolean;
  isAutoIncrement: boolean;
  defaultValue?: string | null;
}

export interface SchemaForeignKeyInfo {
  name: string;
  columnName: string;
  referencedSchema: string;
  referencedTable: string;
  referencedColumn: string;
}

export interface SchemaTableInfo {
  schema: string;
  name: string;
  objectType: 'TABLE' | 'VIEW' | string;
  columns: SchemaColumnInfo[];
  foreignKeys: SchemaForeignKeyInfo[];
  hasRowId?: boolean;
}

export interface SchemaEndpoint {
  connectionId: string;
  database: string | null;
}

export interface SchemaDifference {
  name: string;
  kind: 'Missing from target' | 'Different' | 'Target only';
  details: string[];
  sourceDdl?: string | null;
  targetDdl?: string | null;
}

export interface SchemaComparison {
  differences: SchemaDifference[];
  migrationSql: string;
  hasExecutableSql: boolean;
}

export interface DataTableEndpoint {
  connectionId: string;
  database: string | null;
  schema: string;
  table: string;
}

export interface DataCompareRequest {
  source: DataTableEndpoint;
  target: DataTableEndpoint;
  keyColumns?: string[] | null;
  compareColumns?: string[] | null;
  maxRows?: number;
}

export interface DataRowDiff {
  kind: 'missing-in-target' | 'only-in-target' | 'different' | 'inconclusive';
  keyValues: Record<string, unknown>;
  sourceValues?: Record<string, unknown> | null;
  targetValues?: Record<string, unknown> | null;
  changedColumns: string[];
}

export interface DataCompareResponse {
  keyColumns: string[];
  comparedColumns: string[];
  sourceOnlyColumns: string[];
  targetOnlyColumns: string[];
  sourceRowCount: number;
  targetRowCount: number;
  matchingRowCount: number;
  missingInTargetCount: number;
  onlyInTargetCount: number;
  differentRowCount: number;
  inconclusiveRowCount: number;
  duplicateSourceKeys: number;
  duplicateTargetKeys: number;
  sourceTruncated: boolean;
  targetTruncated: boolean;
  differences: DataRowDiff[];
  syncSql: string;
  hasExecutableSql: boolean;
}

export interface CsvMapping {
  sourceIndex: number;
  targetColumn: string;
}

export interface CsvImportRequest {
  database: string | null;
  schema: string;
  table: string;
  content: string;
  hasHeaders: boolean;
  emptyAsNull: boolean;
  mapping: CsvMapping[] | null;
}

export interface CsvImportPreview {
  headers: string[];
  columns: { name: string; dataType: string; required: boolean }[];
  mapping: CsvMapping[];
  sample: { line: number; values: string[] }[];
  rowCount: number;
  invalidRows: number;
  issues: { line?: number | null; column?: string | null; message: string }[];
  canImport: boolean;
}

export interface DatabaseSchemaResponse {
  connectionId: string;
  kind: DatabaseKind;
  databaseName: string;
  refreshedAt: string;
  objects: SchemaTableInfo[];
}

export interface ResultColumnInfo {
  ordinal: number;
  name: string;
  dataTypeName: string;
  baseSchemaName?: string | null;
  baseTableName?: string | null;
  baseColumnName?: string | null;
  isKey: boolean;
  isUnique: boolean;
  isReadOnly: boolean;
  isAutoIncrement: boolean;
  allowDbNull: boolean;
}

export interface EditabilityReport {
  editable: boolean;
  reason?: string | null;
  targetSchema?: string | null;
  targetTable?: string | null;
  keyColumns: string[];
  editableColumns: string[];
}

export interface QueryResultSet {
  index: number;
  label: string;
  columns: ResultColumnInfo[];
  rows: (unknown | null)[][];
  rowsAffected: number;
  truncated: boolean;
  editability: EditabilityReport;
}

export interface SessionStatus {
  sessionId: string;
  projectId: string;
  connectionId: string;
  kind: DatabaseKind;
  database?: string | null;
  isOpen: boolean;
  inTransaction: boolean;
  transactionAborted: boolean;
  autoCommit: boolean;
  transactionDepth: number;
  serverVersion?: string | null;
}

export interface SessionTransactionResponse {
  session: SessionStatus;
  error?: string | null;
}

export interface ResultFilter {
  column: string;
  operator: 'equals' | 'contains' | 'is-null' | 'is-not-null';
  value?: string;
  valueType?: 'number' | 'text';
}

export interface PlanNode {
  operation: string;
  detail?: string | null;
  estimatedRows?: number | null;
  cost?: number | null;
  children: PlanNode[];
}

export interface QueryPlanResponse {
  roots: PlanNode[];
  raw: string;
}

export interface MonitoredSession {
  id: string;
  user?: string | null;
  database?: string | null;
  state: string;
  seconds?: number | null;
  openTransactions?: number | null;
  wait?: string | null;
  blockedBy?: string | null;
  sql?: string | null;
}

export interface SessionMonitorResponse {
  sessions: MonitoredSession[];
  scope: string;
  note?: string | null;
}

export interface SandboxDataRequest {
  database: string | null;
  schema: string;
  table: string;
  count: number;
  seed: number;
  previewHash?: string;
}

export interface SandboxDataPreview {
  columns: string[];
  sample: (string | null)[][];
  notes: string[];
  count: number;
  previewHash: string;
  canInsert: boolean;
}

export interface ExecuteQueryResponse {
  queryId: string;
  columns: ResultColumnInfo[];
  rows: (unknown | null)[][];
  rowsAffected: number;
  durationMs: number;
  truncated: boolean;
  editability: EditabilityReport;
  error?: string | null;
  resultSets?: QueryResultSet[] | null;
  safeToRefresh?: boolean;
  page?: number;
  pageSize?: number;
  hasMore?: boolean;
  sortColumn?: string | null;
  sortDirection?: 'asc' | 'desc' | null;
  canPageAndSort?: boolean;
  canFilter?: boolean;
  azureFirewall?: AzureFirewallOffer | null;
  unreadableCredential?: 'DatabasePassword' | 'SshPassword' | 'SshKeyPassphrase' | null;
  session?: SessionStatus | null;
}

export interface QueryRunItem {
  id: string;
  projectId: string;
  connectionId: string;
  databaseName?: string | null;
  fileId?: string | null;
  sqlText: string;
  startedAt: string;
  durationMs: number;
  rowCount: number;
  error?: string | null;
}

export interface GridRowUpdate {
  keyValues: Record<string, unknown>;
  changedValues: Record<string, unknown>;
}

export interface GridChangesetRequest {
  projectId: string;
  connectionId: string;
  targetSchema?: string | null;
  targetTable: string;
  keyColumns: string[];
  updates: GridRowUpdate[];
  inserts: Record<string, unknown>[];
  deletes: Record<string, unknown>[];
  database?: string | null;
  sessionId?: string | null;
  columnTypes?: Record<string, string>;
}

export interface GeneratedStatement {
  sql: string;
  parameters: Record<string, unknown>;
}

export interface GridApplyResponse {
  applied: boolean;
  affectedRows: number;
  statements: GeneratedStatement[];
  error?: string | null;
  session?: SessionStatus | null;
}

export interface AiChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiProviderSettings {
  provider: 'openai' | 'anthropic' | 'gemini' | 'openrouter' | 'custom';
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

export interface AiSettingsResponse {
  provider: 'openai' | 'anthropic' | 'gemini' | 'openrouter' | 'custom' | string;
  baseUrl?: string | null;
  model?: string | null;
  hasApiKey: boolean;
  apiKeyUnreadable?: boolean;
  boundOrigin?: string | null;
}

export interface AiModelInfo {
  id: string;
  name?: string | null;
  source: 'live' | 'curated' | string;
}

export interface AiModelsResponse {
  provider: string;
  source: 'live' | 'curated' | string;
  models: AiModelInfo[];
  warning?: string | null;
}

export interface AiTestResponse {
  success: boolean;
  message: string;
  latencyMs: number;
  replyPreview?: string | null;
  provider?: string | null;
  model?: string | null;
}

export interface ExternalSqlFileInspectResponse {
  historyKey?: string | null;
  absolutePath: string;
  fileName: string;
  content: string;
  isInProject: boolean;
  existingFileId?: string | null;
  relativePath?: string | null;
}

export interface UpdateAiSettingsRequest {
  provider: string;
  baseUrl?: string | null;
  model?: string | null;
  apiKey?: string | null;
  clearApiKey?: boolean;
}

export interface AiToolTrace {
  toolName: string;
  argumentsSummary: string;
  resultSummary: string;
}

export interface AiSamplingApprovalRequest {
  approvalId: string;
  sql: string;
  reason: string;
  connectionId: string;
  database?: string | null;
  targetSummary: string;
}

export interface AiApprovalResultResponse {
  approvalId: string;
  approved: boolean;
  columns?: string[] | null;
  rows?: (unknown | null)[][] | null;
  error?: string | null;
}

export interface AiChatResponse {
  reply: string;
  suggestedSql?: string | null;
  contextUsed: string[];
  exposureMode: AiExposureMode;
  usedLocalFallback: boolean;
  toolTraces?: AiToolTrace[] | null;
  pendingApproval?: AiSamplingApprovalRequest | null;
  pendingApprovals?: AiSamplingApprovalRequest[] | null;
}

export interface PruneHistoryResponse {
  deletedCount: number;
  remainingCount: number;
}

export interface AzureFirewallOffer {
  ticket: string;
  ipAddress: string;
  server: string;
  subscription: string;
}

export interface ConnectionTestResponse {
  azureFirewall?: AzureFirewallOffer | null;
  success: boolean;
  message: string;
  latencyMs: number;
  serverVersion?: string | null;
}

export interface DatabaseListResponse {
  connectionId: string;
  kind: DatabaseKind;
  databases: string[];
}

export interface SshTestResponse {
  success: boolean;
  message: string;
  latencyMs: number;
}
