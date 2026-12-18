import type {
  AiApprovalResultResponse,
  AzureFirewallOffer,
  AiChatMessage,
  AiChatResponse,
  AiExposureMode,
  AiModelsResponse,
  AiProviderSettings,
  AiSamplingApprovalRequest,
  AiSettingsResponse,
  AiTestResponse,
  AiToolTrace,
  ConnectionConfig,
  CsvImportPreview,
  CsvImportRequest,
  DataCompareRequest,
  DataCompareResponse,
  QueryPlanResponse,
  ResultFilter,
  SandboxDataPreview,
  SandboxDataRequest,
  SessionMonitorResponse,
  SchemaComparison,
  SchemaEndpoint,
  ConnectionTestResponse,
  DatabaseListResponse,
  DatabaseSchemaResponse,
  ExecuteQueryResponse,
  ExternalSqlFileInspectResponse,
  FileHistoryDetail,
  FileHistoryItem,
  GridApplyResponse,
  GridChangesetRequest,
  ProjectManifest,
  PruneHistoryResponse,
  QueryRunItem,
  SessionStatus,
  SessionTransactionResponse,
  SqlFileContentResponse,
  SqlFileEntry,
  WorkspaceStateEnvelope,
  WorkspaceStateSnapshot,
  SshProfile,
  SshTestResponse,
  UpdateAiSettingsRequest,
} from './types';

interface EngineConn {
  baseUrl: string;
  sessionToken?: string;
}

let cachedEngine: Promise<EngineConn> | null = null;

async function resolveEngine(): Promise<EngineConn> {
  if (!cachedEngine) {
    cachedEngine = (async () => {
      if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
        const { invoke } = await import('@tauri-apps/api/core');
        return invoke<EngineConn>('get_engine_connection');
      }
      return { baseUrl: '' };
    })();
  }
  return cachedEngine;
}

export class EngineError extends Error {
  constructor(
    message: string,
    public readonly azureFirewall?: AzureFirewallOffer,
    public readonly status?: number,
    public readonly revision?: number,
    public readonly conflictState?: WorkspaceStateSnapshot | null,
  ) {
    super(message);
  }
}

type FrontendDiagnosticEvent =
  | 'ready'
  | 'uncaught-error'
  | 'unhandled-rejection'
  | 'request-failed'
  | 'invalid-response'
  | 'stream-interrupted';

const lastDiagnosticAt = new Map<FrontendDiagnosticEvent, number>();

export function reportFrontendDiagnostic(event: FrontendDiagnosticEvent, location?: ErrorEvent) {
  const now = Date.now();
  const last = lastDiagnosticAt.get(event);
  if (last !== undefined && now - last < 30_000) return;
  lastDiagnosticAt.set(event, now);

  // Send only the event category. Browser errors can contain URLs or data from a query.
  void resolveEngine().then((engine) => {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (engine.sessionToken) headers.set('Authorization', `Bearer ${engine.sessionToken}`);
    return fetch(`${engine.baseUrl}/api/diagnostics/frontend`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ event, line: location?.lineno, column: location?.colno }),
    });
  }).catch(() => {
    // An unavailable engine may also prevent reporting diagnostics.
  });
}

async function fetchEngine(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (!init.signal?.aborted) reportFrontendDiagnostic('request-failed');
    throw error;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const engine = await resolveEngine();
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (engine.sessionToken) {
    headers.set('Authorization', `Bearer ${engine.sessionToken}`);
  }

  const res = await fetchEngine(`${engine.baseUrl}${path}`, { ...init, headers });
  if (!res.ok) {
    const text = await res.text();
    let azureFirewall: AzureFirewallOffer | undefined;
    let revision: number | undefined;
    let conflictState: WorkspaceStateSnapshot | null | undefined;
    let message = text || `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text) as {
        revision?: number;
        state?: WorkspaceStateSnapshot | null;
        error?: string;
        message?: string;
        azureFirewall?: AzureFirewallOffer;
      };
      revision = parsed.revision;
      conflictState = parsed.state;
      azureFirewall = parsed.azureFirewall;
      if (parsed.error) message = parsed.error;
      else if (parsed.message) message = parsed.message;
    } catch {
      // keep raw text
    }
    throw new EngineError(message, azureFirewall, res.status, revision, conflictState);
  }
  if (res.status === 204) {
    return undefined as T;
  }
  try {
    return await res.json() as T;
  } catch (error) {
    if (!init?.signal?.aborted) reportFrontendDiagnostic('invalid-response');
    throw error;
  }
}

export const api = {
  addAzureFirewallRule: (ticket: string) =>
    request<void>('/api/azure/firewall', { method: 'POST', body: JSON.stringify({ ticket }) }),

  getObjectDdl: (projectId: string, connectionId: string, database: string | null, schema: string, name: string) =>
    request<{ sql: string }>(`/api/projects/${projectId}/connections/${connectionId}/ddl`, {
      method: 'POST', body: JSON.stringify({ database, schema, name }),
    }),

  changeObject: (projectId: string, connectionId: string, database: string | null, schema: string,
    name: string, objectType: string, operation: 'drop' | 'rename', newName?: string) =>
    request<void>(`/api/projects/${projectId}/connections/${connectionId}/object`, {
      method: 'POST', body: JSON.stringify({ database, schema, name, objectType, operation, newName }),
    }),

  transferDatabase: (projectId: string, connectionId: string, database: string | null,
    operation: 'import' | 'export', path: string, target?: string) =>
    request<void>(`/api/projects/${projectId}/connections/${connectionId}/transfer`, {
      method: 'POST', body: JSON.stringify({ database, operation, path, target }),
    }),

  compareSchemas: (projectId: string, source: SchemaEndpoint, target: SchemaEndpoint) =>
    request<SchemaComparison>(`/api/projects/${projectId}/schema/compare`, {
      method: 'POST', body: JSON.stringify({ source, target }),
    }),

  compareData: (projectId: string, payload: DataCompareRequest) =>
    request<DataCompareResponse>(`/api/projects/${projectId}/data/compare`, {
      method: 'POST', body: JSON.stringify(payload),
    }),

  previewCsv: (projectId: string, connectionId: string, csv: CsvImportRequest) =>
    request<CsvImportPreview>(`/api/projects/${projectId}/connections/${connectionId}/csv/preview`, {
      method: 'POST', body: JSON.stringify(csv),
    }),

  importCsv: (projectId: string, connectionId: string, csv: CsvImportRequest) =>
    request<{ importedRows: number }>(`/api/projects/${projectId}/connections/${connectionId}/csv/import`, {
      method: 'POST', body: JSON.stringify(csv),
    }),

  explainQuery: (projectId: string, connectionId: string, database: string | null, sql: string, signal?: AbortSignal) =>
    request<QueryPlanResponse>(`/api/projects/${projectId}/connections/${connectionId}/explain`, {
      method: 'POST', body: JSON.stringify({ database, sql }), signal,
    }),

  monitorSessions: (projectId: string, connectionId: string, database: string | null, signal?: AbortSignal) =>
    request<SessionMonitorResponse>(`/api/projects/${projectId}/connections/${connectionId}/monitor` +
      (database ? `?database=${encodeURIComponent(database)}` : ''), { signal }),

  previewSandbox: (projectId: string, connectionId: string, config: SandboxDataRequest) =>
    request<SandboxDataPreview>(`/api/projects/${projectId}/connections/${connectionId}/test-data/preview`, {
      method: 'POST', body: JSON.stringify(config),
    }),

  insertSandbox: (projectId: string, connectionId: string, config: SandboxDataRequest) =>
    request<{ insertedRows: number }>(`/api/projects/${projectId}/connections/${connectionId}/test-data/insert`, {
      method: 'POST', body: JSON.stringify(config),
    }),

  health: () => request<{ status: string; engine: string; runtime: string }>('/api/health'),

  // Projects
  getWorkspaceState: () => request<WorkspaceStateEnvelope>('/api/workspace/state'),
  saveWorkspaceState: (state: WorkspaceStateSnapshot, expectedRevision?: number | null, clientSequence?: number | null) =>
    request<WorkspaceStateEnvelope>('/api/workspace/state', {
      method: 'PUT',
      body: JSON.stringify({ state, expectedRevision, clientSequence }),
    }),

  listProjects: () => request<ProjectManifest[]>('/api/projects'),
  createProject: (name: string, rootPath: string, seedSample = false) =>
    request<ProjectManifest>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name, rootPath, seedSample }),
    }),
  updateProject: (projectId: string, name: string) =>
    request<ProjectManifest>(`/api/projects/${projectId}`, {
      method: 'PUT',
      body: JSON.stringify({ name }),
    }),
  deleteProject: (projectId: string) =>
    request<void>(`/api/projects/${projectId}`, { method: 'DELETE' }),

  // Named SQL Files
  createSqlFile: (
    projectId: string,
    payload: {
      displayName: string;
      defaultConnectionId?: string | null;
      defaultDatabase?: string | null;
      initialContent?: string;
      sourceHistoryFileId?: string | null;
      folder?: string | null;
      tags?: string[];
    }
  ) =>
    request<SqlFileContentResponse>(`/api/projects/${projectId}/files`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getSqlFile: (projectId: string, fileId: string) =>
    request<SqlFileContentResponse>(`/api/projects/${projectId}/files/${fileId}`),

  saveSqlFile: (
    projectId: string,
    fileId: string,
    content: string,
    opts?: {
      displayName?: string;
      defaultConnectionId?: string | null;
      defaultDatabase?: string | null;
      trigger?: string;
      label?: string;
    }
  ) =>
    request<SqlFileContentResponse>(`/api/projects/${projectId}/files/${fileId}`, {
      method: 'PUT',
      body: JSON.stringify({ content, ...opts }),
    }),

  updateSqlFileMeta: (
    projectId: string,
    fileId: string,
    meta: {
      displayName?: string;
      folder?: string | null;
      description?: string | null;
      tags?: string[];
      defaultConnectionId?: string | null;
      defaultDatabase?: string | null;
    }
  ) =>
    request<SqlFileEntry>(`/api/projects/${projectId}/files/${fileId}/meta`, {
      method: 'PATCH',
      body: JSON.stringify(meta),
    }),

  deleteSqlFile: (projectId: string, fileId: string, deleteFromDisk = false) =>
    request<void>(`/api/projects/${projectId}/files/${fileId}?deleteFromDisk=${deleteFromDisk}`, {
      method: 'DELETE',
    }),

  inspectExternalSqlFile: (projectId: string, filePath: string) =>
    request<ExternalSqlFileInspectResponse>(`/api/projects/${projectId}/files/inspect-external`, {
      method: 'POST',
      body: JSON.stringify({ filePath }),
    }),

  registerExistingProjectFile: (projectId: string, filePath: string, displayName?: string) =>
    request<SqlFileContentResponse>(`/api/projects/${projectId}/files/register-existing`, {
      method: 'POST',
      body: JSON.stringify({ filePath, displayName }),
    }),

  saveExternalSqlFile: (filePath: string, content: string, projectId?: string) =>
    request<{ historyKey?: string } | void>('/api/files/external', {
      method: 'PUT',
      body: JSON.stringify({ filePath, content, projectId }),
    }),

  // File History
  recordAutosaveSnapshot: (projectId: string, fileId: string, content: string, minIntervalSeconds?: number) =>
    request<{ recorded: boolean; item?: FileHistoryItem | null }>(
      `/api/projects/${projectId}/files/${encodeURIComponent(fileId)}/autosave`, {
        method: 'POST', body: JSON.stringify({ content, minIntervalSeconds }),
      }),

  revertDraftSnapshot: (projectId: string, fileId: string, historyId: number, currentBufferContent?: string | null) =>
    request<{ content: string; historyId: number }>(
      `/api/projects/${projectId}/drafts/${encodeURIComponent(fileId)}/revert/${historyId}`, {
        method: 'POST', body: JSON.stringify({ currentBufferContent }),
      }),

  listFileHistory: (projectId: string, fileId: string) =>
    request<FileHistoryItem[]>(`/api/projects/${projectId}/files/${encodeURIComponent(fileId)}/history`),

  getHistoryDetail: (historyId: number) => request<FileHistoryDetail>(`/api/history/${historyId}`),

  revertSqlFile: (projectId: string, fileId: string, historyId: number, currentBufferContent?: string) =>
    request<SqlFileContentResponse>(`/api/projects/${projectId}/files/${encodeURIComponent(fileId)}/revert/${historyId}`, {
      method: 'POST',
      body: JSON.stringify({ currentBufferContent: currentBufferContent ?? null }),
    }),

  createCheckpoint: (projectId: string, fileId: string, content: string, label: string) =>
    request<FileHistoryItem>(`/api/projects/${projectId}/files/${encodeURIComponent(fileId)}/checkpoints`, {
      method: 'POST',
      body: JSON.stringify({ content, label }),
    }),

  pruneFileHistory: (projectId: string, fileId: string, keep = 50) =>
    request<PruneHistoryResponse>(`/api/projects/${projectId}/files/${encodeURIComponent(fileId)}/history/prune?keep=${keep}`, {
      method: 'DELETE',
    }),

  // Connections & SSH Profiles
  upsertConnection: (projectId: string, connection: ConnectionConfig, password?: string, clearPassword?: boolean) =>
    request<ConnectionConfig>(`/api/projects/${projectId}/connections`, {
      method: 'POST',
      body: JSON.stringify({ connection, password, ...(clearPassword ? { clearPassword: true } : {}) }),
    }),

  duplicateConnection: (projectId: string, connectionId: string) =>
    request<ConnectionConfig>(`/api/projects/${projectId}/connections/${connectionId}/duplicate`, {
      method: 'POST',
    }),

  deleteConnection: (projectId: string, connectionId: string) =>
    request<void>(`/api/projects/${projectId}/connections/${connectionId}`, { method: 'DELETE' }),

  upsertSshProfile: (projectId: string, profile: SshProfile, secret?: string, clearSecret?: boolean) =>
    request<SshProfile>(`/api/projects/${projectId}/ssh-profiles`, {
      method: 'POST',
      body: JSON.stringify({ profile, secret, ...(clearSecret ? { clearSecret: true } : {}) }),
    }),

  deleteSshProfile: (projectId: string, sshProfileId: string) =>
    request<void>(`/api/projects/${projectId}/ssh-profiles/${sshProfileId}`, { method: 'DELETE' }),

  testSshProfile: (projectId: string, sshProfileId: string) =>
    request<SshTestResponse>(`/api/projects/${projectId}/ssh-profiles/${sshProfileId}/test`, { method: 'POST' }),

  testConnectionConfig: (projectId: string, connection: ConnectionConfig, password?: string, clearPassword?: boolean) =>
    request<ConnectionTestResponse>(`/api/projects/${projectId}/connections/test`, {
      method: 'POST',
      body: JSON.stringify({ connection, password, ...(clearPassword ? { clearPassword: true } : {}) }),
    }),

  listAdHocDatabases: (projectId: string, connection: ConnectionConfig, password?: string, clearPassword?: boolean) =>
    request<DatabaseListResponse>(`/api/projects/${projectId}/connections/databases`, {
      method: 'POST',
      body: JSON.stringify({ connection, password, ...(clearPassword ? { clearPassword: true } : {}) }),
    }),

  testConnection: (projectId: string, connectionId: string) =>
    request<ConnectionTestResponse>(`/api/projects/${projectId}/connections/${connectionId}/test`, {
      method: 'POST',
    }),

  listDatabases: (projectId: string, connectionId: string) =>
    request<DatabaseListResponse>(`/api/projects/${projectId}/connections/${connectionId}/databases`),

  getSchema: (projectId: string, connectionId: string, refresh = false, database?: string | null) => {
    const params = new URLSearchParams({ refresh: String(refresh) });
    if (database) params.set('database', database);
    return request<DatabaseSchemaResponse>(
      `/api/projects/${projectId}/connections/${connectionId}/schema?${params.toString()}`
    );
  },

  // Queries & Editable Grid
  executeQuery: (
    projectId: string,
    connectionId: string,
    sql: string,
    fileId?: string | null,
    database?: string | null,
    queryId?: string,
    opts?: {
      page?: number;
      pageSize?: number;
      sortColumn?: string | null;
      sortDirection?: 'asc' | 'desc' | null;
      sessionId?: string | null;
      historyFileId?: string | null;
      filters?: ResultFilter[];
    }
  ) =>
    request<ExecuteQueryResponse>('/api/queries/execute', {
      method: 'POST',
      body: JSON.stringify({
        projectId,
        connectionId,
        sql,
        fileId,
        database,
        queryId,
        page: opts?.page ?? 1,
        pageSize: opts?.pageSize,
        sortColumn: opts?.sortColumn ?? null,
        sortDirection: opts?.sortDirection ?? null,
        sessionId: opts?.sessionId ?? null,
        historyFileId: opts?.historyFileId,
        filters: opts?.filters,
      }),
    }),

  getSessionStatus: (sessionId: string) =>
    request<SessionStatus>(`/api/sessions/${encodeURIComponent(sessionId)}`),

  sessionTransaction: (
    sessionId: string,
    payload: {
      projectId: string;
      connectionId: string;
      database?: string | null;
      action: 'begin' | 'commit' | 'rollback' | 'set_autocommit';
      autoCommit?: boolean;
    }
  ) =>
    request<SessionTransactionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/transaction`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  closeSession: (sessionId: string) =>
    request<{ closed: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    }),

  cancelQuery: (queryId: string) =>
    request<{ cancelled: boolean }>(`/api/queries/${queryId}/cancel`, { method: 'POST' }),

  listQueryRuns: (projectId: string, limit = 100) =>
    request<QueryRunItem[]>(`/api/projects/${projectId}/query-runs?limit=${limit}`),

  previewGridChanges: (changeset: GridChangesetRequest) =>
    request<GridApplyResponse>('/api/grid/preview', {
      method: 'POST',
      body: JSON.stringify(changeset),
    }),

  applyGridChanges: (changeset: GridChangesetRequest) =>
    request<GridApplyResponse>('/api/grid/apply', {
      method: 'POST',
      body: JSON.stringify(changeset),
    }),

  // AI Assistant
  getAiSettings: () => request<AiSettingsResponse>('/api/ai/settings'),

  saveAiSettings: (payload: UpdateAiSettingsRequest) =>
    request<AiSettingsResponse>('/api/ai/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  listAiModels: (payload: { provider: string; baseUrl?: string | null; apiKey?: string | null }, signal?: AbortSignal) =>
    request<AiModelsResponse>('/api/ai/models', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  testAiConnection: (payload: {
    provider: string;
    baseUrl?: string | null;
    model?: string | null;
    apiKey?: string | null;
  }) =>
    request<AiTestResponse>('/api/ai/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  resolveAiApproval: (approvalId: string, approved: boolean) =>
    request<AiApprovalResultResponse>(`/api/ai/approvals/${approvalId}`, {
      method: 'POST',
      body: JSON.stringify({ approved }),
    }),

  aiChat: (payload: {
    projectId: string;
    connectionId?: string | null;
    database?: string | null;
    activeSql?: string;
    lastError?: string | null;
    exposureMode: AiExposureMode;
    messages: AiChatMessage[];
    providerSettings?: AiProviderSettings;
  }) =>
    request<AiChatResponse>('/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  streamAiChat: async (
    payload: {
      projectId: string;
      connectionId?: string | null;
      database?: string | null;
      activeSql?: string;
      lastError?: string | null;
      exposureMode: AiExposureMode;
      messages: AiChatMessage[];
      providerSettings?: AiProviderSettings;
    },
    handlers: {
      onContext?: (contextUsed: string[]) => void;
      onTool?: (trace: AiToolTrace) => void;
      onDelta?: (text: string) => void;
      onApprovalRequired?: (req: AiSamplingApprovalRequest) => void;
      onDone?: (res: AiChatResponse) => void;
      onError?: (message: string) => void;
    },
    signal?: AbortSignal
  ): Promise<void> => {
    const engine = await resolveEngine();
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (engine.sessionToken) {
      headers.set('Authorization', `Bearer ${engine.sessionToken}`);
    }

    const res = await fetchEngine(`${engine.baseUrl}/api/ai/chat/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
    });

    if (!res.ok || !res.body) {
      const text = await res.text();
      throw new Error(text || `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const dispatchBlock = (block: string) => {
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const rawLine of block.split(/\r?\n/)) {
        if (rawLine.startsWith('event:')) eventName = rawLine.slice(6).trim();
        else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trim());
      }
      if (dataLines.length === 0) return;
      const rawJson = dataLines.join('\n');
      try {
        const parsed = JSON.parse(rawJson);
        if (eventName === 'context') handlers.onContext?.(parsed.contextUsed ?? []);
        else if (eventName === 'tool') handlers.onTool?.(parsed as AiToolTrace);
        else if (eventName === 'delta') handlers.onDelta?.(String(parsed.text ?? ''));
        else if (eventName === 'approval_required') handlers.onApprovalRequired?.(parsed as AiSamplingApprovalRequest);
        else if (eventName === 'done') handlers.onDone?.(parsed as AiChatResponse);
        else if (eventName === 'error') handlers.onError?.(String(parsed.message ?? 'Stream error'));
      } catch {
        // Ignore malformed SSE frame
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() ?? '';
        for (const part of parts) {
          if (part.trim()) dispatchBlock(part);
        }
      }
    } catch (error) {
      if (!signal?.aborted) reportFrontendDiagnostic('stream-interrupted');
      throw error;
    }

    if (buffer.trim()) {
      dispatchBlock(buffer);
    }
  },
};
