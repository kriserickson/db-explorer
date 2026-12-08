import type {
  AiChatMessage,
  AiChatResponse,
  AiExposureMode,
  AiProviderSettings,
  ConnectionConfig,
  ConnectionTestResponse,
  DatabaseSchemaResponse,
  ExecuteQueryResponse,
  FileHistoryDetail,
  FileHistoryItem,
  GridApplyResponse,
  GridChangesetRequest,
  ProjectManifest,
  SqlFileContentResponse,
  SshProfile,
} from './types';

interface EngineConn {
  baseUrl: string;
  sessionToken?: string;
}

let cachedEngine: Promise<EngineConn> | null = null;

async function resolveEngine(): Promise<EngineConn> {
  if (!cachedEngine) {
    cachedEngine = (async () => {
      // When hosted inside Tauri, fetch ephemeral sidecar URL + Bearer token over IPC
      if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
        const { invoke } = await import('@tauri-apps/api/core');
        return invoke<EngineConn>('get_engine_connection');
      }
      // In standalone Vite dev mode, proxy /api -> http://127.0.0.1:5142
      return { baseUrl: '' };
    })();
  }
  return cachedEngine;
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

  const res = await fetch(`${engine.baseUrl}${path}`, { ...init, headers });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () => request<{ status: string; engine: string; runtime: string }>('/api/health'),

  listProjects: () => request<ProjectManifest[]>('/api/projects'),
  createProject: (name: string, rootPath: string, seedSample = false) =>
    request<ProjectManifest>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name, rootPath, seedSample }),
    }),

  createSqlFile: (
    projectId: string,
    displayName: string,
    defaultConnectionId?: string | null,
    initialContent?: string
  ) =>
    request<SqlFileContentResponse>(`/api/projects/${projectId}/files`, {
      method: 'POST',
      body: JSON.stringify({ displayName, defaultConnectionId, initialContent }),
    }),

  getSqlFile: (projectId: string, fileId: string) =>
    request<SqlFileContentResponse>(`/api/projects/${projectId}/files/${fileId}`),

  saveSqlFile: (
    projectId: string,
    fileId: string,
    content: string,
    opts?: { displayName?: string; defaultConnectionId?: string | null; trigger?: string; label?: string }
  ) =>
    request<SqlFileContentResponse>(`/api/projects/${projectId}/files/${fileId}`, {
      method: 'PUT',
      body: JSON.stringify({ content, ...opts }),
    }),

  listFileHistory: (projectId: string, fileId: string) =>
    request<FileHistoryItem[]>(`/api/projects/${projectId}/files/${fileId}/history`),

  getHistoryDetail: (historyId: number) => request<FileHistoryDetail>(`/api/history/${historyId}`),

  revertSqlFile: (projectId: string, fileId: string, historyId: number) =>
    request<SqlFileContentResponse>(`/api/projects/${projectId}/files/${fileId}/revert/${historyId}`, {
      method: 'POST',
    }),

  upsertConnection: (projectId: string, connection: ConnectionConfig, password?: string) =>
    request<ConnectionConfig>(`/api/projects/${projectId}/connections`, {
      method: 'POST',
      body: JSON.stringify({ connection, password }),
    }),

  upsertSshProfile: (projectId: string, profile: SshProfile, secret?: string) =>
    request<SshProfile>(`/api/projects/${projectId}/ssh-profiles`, {
      method: 'POST',
      body: JSON.stringify({ profile, secret }),
    }),

  testConnection: (projectId: string, connectionId: string) =>
    request<ConnectionTestResponse>(`/api/projects/${projectId}/connections/${connectionId}/test`, {
      method: 'POST',
    }),

  getSchema: (projectId: string, connectionId: string, refresh = false) =>
    request<DatabaseSchemaResponse>(
      `/api/projects/${projectId}/connections/${connectionId}/schema?refresh=${refresh}`
    ),

  executeQuery: (projectId: string, connectionId: string, sql: string, fileId?: string | null) =>
    request<ExecuteQueryResponse>('/api/queries/execute', {
      method: 'POST',
      body: JSON.stringify({ projectId, connectionId, sql, fileId }),
    }),

  cancelQuery: (queryId: string) =>
    request<{ cancelled: boolean }>(`/api/queries/${queryId}/cancel`, { method: 'POST' }),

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

  aiChat: (payload: {
    projectId: string;
    connectionId?: string | null;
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
};
