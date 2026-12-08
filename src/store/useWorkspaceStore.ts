import { create } from 'zustand';
import { api } from '../api/client';
import type {
  AiExposureMode,
  DatabaseSchemaResponse,
  ExecuteQueryResponse,
  ProjectManifest,
  SqlFileEntry,
} from '../api/types';

export interface PendingCellEdit {
  rowIndex: number;
  columnName: string;
  originalValue: unknown;
  newValue: unknown;
}

interface WorkspaceState {
  projects: ProjectManifest[];
  activeProjectId: string | null;
  activeFile: SqlFileEntry | null;
  activeConnectionId: string | null;
  editorContent: string;
  isDirty: boolean;
  schemas: Record<string, DatabaseSchemaResponse>;
  isExecuting: boolean;
  queryResult: ExecuteQueryResponse | null;
  pendingEdits: Record<string, PendingCellEdit>; // key: `${rowIndex}::${columnName}`
  historyFileId: string | null;
  showConnectionModal: boolean;
  showAiPanel: boolean;
  aiExposureMode: AiExposureMode;
  statusMessage: string;

  bootstrap: () => Promise<void>;
  selectProject: (projectId: string) => Promise<void>;
  openFile: (projectId: string, fileId: string) => Promise<void>;
  createFile: (displayName: string) => Promise<void>;
  setEditorContent: (sql: string) => void;
  setActiveConnectionId: (connectionId: string | null) => void;
  saveActiveFile: (trigger?: string, label?: string) => Promise<void>;
  refreshSchema: (connectionId: string, force?: boolean) => Promise<void>;
  runActiveQuery: (sqlOverride?: string) => Promise<void>;
  stageCellEdit: (rowIndex: number, columnName: string, originalValue: unknown, newValue: unknown) => void;
  clearPendingEdits: () => void;
  openHistoryModal: (fileId: string | null) => void;
  setShowConnectionModal: (open: boolean) => void;
  setShowAiPanel: (open: boolean) => void;
  setAiExposureMode: (mode: AiExposureMode) => void;
  setStatusMessage: (msg: string) => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  projects: [],
  activeProjectId: null,
  activeFile: null,
  activeConnectionId: null,
  editorContent: '',
  isDirty: false,
  schemas: {},
  isExecuting: false,
  queryResult: null,
  pendingEdits: {},
  historyFileId: null,
  showConnectionModal: false,
  showAiPanel: true,
  aiExposureMode: 'SchemaOnly',
  statusMessage: 'Connecting to C# engine...',

  bootstrap: async () => {
    try {
      const projects = await api.listProjects();
      set({ projects, statusMessage: 'Engine ready' });
      if (projects.length > 0) {
        await get().selectProject(projects[0].id);
      }
    } catch (err) {
      set({ statusMessage: `Engine unreachable: ${err instanceof Error ? err.message : String(err)}` });
    }
  },

  selectProject: async (projectId) => {
    const project = get().projects.find((p) => p.id === projectId);
    if (!project) return;
    const defaultConn = project.connections[0]?.id ?? null;
    set({ activeProjectId: projectId, activeConnectionId: defaultConn, queryResult: null, pendingEdits: {} });

    if (defaultConn) {
      void get().refreshSchema(defaultConn, false);
    }
    if (project.files.length > 0) {
      await get().openFile(projectId, project.files[0].id);
    } else {
      set({ activeFile: null, editorContent: '', isDirty: false });
    }
  },

  openFile: async (projectId, fileId) => {
    const res = await api.getSqlFile(projectId, fileId);
    set({
      activeFile: res.file,
      editorContent: res.content,
      isDirty: false,
      activeConnectionId: res.file.defaultConnectionId ?? get().activeConnectionId,
      statusMessage: `Opened ${res.file.displayName}`,
    });
  },

  createFile: async (displayName) => {
    const { activeProjectId, activeConnectionId } = get();
    if (!activeProjectId) return;
    const res = await api.createSqlFile(activeProjectId, displayName, activeConnectionId);
    const projects = await api.listProjects();
    set({
      projects,
      activeFile: res.file,
      editorContent: res.content,
      isDirty: false,
      statusMessage: `Created "${res.file.displayName}"`,
    });
  },

  setEditorContent: (sql) => set({ editorContent: sql, isDirty: true }),

  setActiveConnectionId: (connectionId) => {
    set({ activeConnectionId: connectionId });
    if (connectionId && !get().schemas[connectionId]) {
      void get().refreshSchema(connectionId, false);
    }
  },

  saveActiveFile: async (trigger = 'save', label) => {
    const { activeProjectId, activeFile, editorContent, activeConnectionId } = get();
    if (!activeProjectId || !activeFile) return;
    const res = await api.saveSqlFile(activeProjectId, activeFile.id, editorContent, {
      defaultConnectionId: activeConnectionId,
      trigger,
      label,
    });
    const projects = await api.listProjects();
    set({
      projects,
      activeFile: res.file,
      isDirty: false,
      statusMessage: `Saved "${res.file.displayName}" (snapshot recorded)`,
    });
  },

  refreshSchema: async (connectionId, force = true) => {
    const { activeProjectId } = get();
    if (!activeProjectId) return;
    try {
      const schema = await api.getSchema(activeProjectId, connectionId, force);
      set((s) => ({
        schemas: { ...s.schemas, [connectionId]: schema },
        statusMessage: `Loaded ${schema.objects.length} schema objects`,
      }));
    } catch (err) {
      set({ statusMessage: `Schema error: ${err instanceof Error ? err.message : String(err)}` });
    }
  },

  runActiveQuery: async (sqlOverride) => {
    const { activeProjectId, activeConnectionId, activeFile, editorContent } = get();
    if (!activeProjectId || !activeConnectionId) {
      set({ statusMessage: 'Select a connection first.' });
      return;
    }
    const sql = (sqlOverride ?? editorContent).trim();
    if (!sql) return;

    set({ isExecuting: true, pendingEdits: {}, statusMessage: 'Executing query...' });
    try {
      const result = await api.executeQuery(activeProjectId, activeConnectionId, sql, activeFile?.id);
      set({
        queryResult: result,
        isExecuting: false,
        statusMessage: result.error
          ? `Query error (${result.durationMs} ms)`
          : `${result.rows.length} rows in ${result.durationMs} ms${result.editability.editable ? ' · Grid Editable' : ''}`,
      });
    } catch (err) {
      set({
        isExecuting: false,
        statusMessage: `Execution failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  },

  stageCellEdit: (rowIndex, columnName, originalValue, newValue) => {
    const key = `${rowIndex}::${columnName}`;
    set((s) => {
      const next = { ...s.pendingEdits };
      if (String(originalValue ?? '') === String(newValue ?? '')) {
        delete next[key];
      } else {
        next[key] = { rowIndex, columnName, originalValue, newValue };
      }
      return { pendingEdits: next };
    });
  },

  clearPendingEdits: () => set({ pendingEdits: {} }),
  openHistoryModal: (fileId) => set({ historyFileId: fileId }),
  setShowConnectionModal: (open) => set({ showConnectionModal: open }),
  setShowAiPanel: (open) => set({ showAiPanel: open }),
  setAiExposureMode: (mode) => set({ aiExposureMode: mode }),
  setStatusMessage: (msg) => set({ statusMessage: msg }),
}));
