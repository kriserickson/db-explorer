import { create } from 'zustand';
import { api } from '../api/client';
import type {
  AiExposureMode,
  ConnectionConfig,
  DatabaseSchemaResponse,
  ExecuteQueryResponse,
  ProjectManifest,
} from '../api/types';

export interface PendingCellEdit {
  rowIndex: number;
  columnName: string;
  originalValue: unknown;
  newValue: unknown;
}

export interface EditorTab {
  tabId: string;
  fileId: string | null; // null = scratch console
  title: string;
  relativePath?: string;
  content: string;
  savedContent: string;
  isDirty: boolean;
  connectionId: string | null;
  database: string | null;
  isExecuting: boolean;
  activeQueryId: string | null;
  queryResult: ExecuteQueryResponse | null;
  pendingEdits: Record<string, PendingCellEdit>;
}

export function schemaCacheKey(connectionId: string, database?: string | null): string {
  return `${connectionId}::${database ?? ''}`;
}

let scratchCounter = 1;

interface WorkspaceState {
  projects: ProjectManifest[];
  activeProjectId: string | null;
  tabs: EditorTab[];
  activeTabId: string | null;
  databasesByConn: Record<string, string[]>;
  schemas: Record<string, DatabaseSchemaResponse>;
  historyFileId: string | null;
  showConnectionModal: boolean;
  editingConnection: ConnectionConfig | null;
  showProjectModal: boolean;
  showSshModal: boolean;
  showCommandPalette: boolean;
  showAiPanel: boolean;
  aiExposureMode: AiExposureMode;
  statusMessage: string;

  bootstrap: () => Promise<void>;
  reloadProjects: () => Promise<ProjectManifest[]>;
  selectProject: (projectId: string) => Promise<void>;

  // Tabs & SQL Files
  openFile: (projectId: string, fileId: string) => Promise<void>;
  openScratchTab: (opts?: { title?: string; content?: string; connectionId?: string | null; database?: string | null }) => void;
  closeTab: (tabId: string) => void;
  setActiveTab: (tabId: string) => void;
  createFile: (displayName: string, folder?: string | null, tags?: string[]) => Promise<void>;
  updateFileMeta: (
    fileId: string,
    meta: { displayName?: string; folder?: string | null; tags?: string[] }
  ) => Promise<void>;
  deleteFile: (fileId: string, deleteFromDisk?: boolean) => Promise<void>;
  setActiveTabContent: (sql: string) => void;
  setActiveTabConnection: (connectionId: string | null, database?: string | null) => void;
  setActiveTabDatabase: (database: string | null) => void;
  saveActiveTab: (trigger?: string, label?: string) => Promise<void>;

  // Connections, Databases & Schema
  loadDatabases: (connectionId: string) => Promise<string[]>;
  refreshSchema: (connectionId: string, force?: boolean, database?: string | null) => Promise<void>;
  deleteConnection: (connectionId: string) => Promise<void>;
  deleteSshProfile: (sshProfileId: string) => Promise<void>;

  // Query Execution & Grid Edits
  runActiveQuery: (sqlOverride?: string, targetOverride?: { connectionId: string; database?: string | null }) => Promise<void>;
  cancelActiveQuery: () => Promise<void>;
  stageCellEdit: (rowIndex: number, columnName: string, originalValue: unknown, newValue: unknown) => void;
  clearPendingEdits: () => void;

  // Modals & UI
  openHistoryModal: (fileId: string | null) => void;
  openConnectionModal: (editing?: ConnectionConfig | null) => void;
  closeConnectionModal: () => void;
  setShowProjectModal: (open: boolean) => void;
  setShowSshModal: (open: boolean) => void;
  setShowCommandPalette: (open: boolean) => void;
  setShowAiPanel: (open: boolean) => void;
  setAiExposureMode: (mode: AiExposureMode) => void;
  setStatusMessage: (msg: string) => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => {
  const updateTab = (tabId: string, updater: (t: EditorTab) => EditorTab) => {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.tabId === tabId ? updater(t) : t)),
    }));
  };

  return {
    projects: [],
    activeProjectId: null,
    tabs: [],
    activeTabId: null,
    databasesByConn: {},
    schemas: {},
    historyFileId: null,
    showConnectionModal: false,
    editingConnection: null,
    showProjectModal: false,
    showSshModal: false,
    showCommandPalette: false,
    showAiPanel: true,
    aiExposureMode: 'SchemaOnly',
    statusMessage: 'Connecting to C# engine...',

    bootstrap: async () => {
      try {
        const projects = await api.listProjects();
        set({ projects, statusMessage: 'Engine ready' });
        if (projects.length > 0) {
          const currentId = get().activeProjectId;
          const targetId = currentId && projects.some((p) => p.id === currentId) ? currentId : projects[0].id;
          await get().selectProject(targetId);
        }
      } catch (err) {
        set({ statusMessage: `Engine unreachable: ${err instanceof Error ? err.message : String(err)}` });
      }
    },

    reloadProjects: async () => {
      const projects = await api.listProjects();
      set({ projects });
      return projects;
    },

    selectProject: async (projectId) => {
      const project = get().projects.find((p) => p.id === projectId);
      if (!project) return;

      const defaultConn = project.connections[0] ?? null;
      set({
        activeProjectId: projectId,
        tabs: [],
        activeTabId: null,
        databasesByConn: {},
        schemas: {},
      });

      if (defaultConn) {
        void get().loadDatabases(defaultConn.id);
        void get().refreshSchema(defaultConn.id, false, defaultConn.database ?? null);
      }

      if (project.files.length > 0) {
        await get().openFile(projectId, project.files[0].id);
      } else {
        get().openScratchTab({
          title: 'Console 1',
          connectionId: defaultConn?.id ?? null,
          database: defaultConn?.database ?? null,
        });
      }
    },

    openFile: async (projectId, fileId) => {
      const existing = get().tabs.find((t) => t.fileId === fileId);
      if (existing) {
        set({ activeTabId: existing.tabId, statusMessage: `Switched to ${existing.title}` });
        return;
      }

      const res = await api.getSqlFile(projectId, fileId);
      const project = get().projects.find((p) => p.id === projectId);
      const connId = res.file.defaultConnectionId ?? project?.connections[0]?.id ?? null;
      const conn = project?.connections.find((c) => c.id === connId);
      const db = res.file.defaultDatabase ?? conn?.database ?? null;

      const tab: EditorTab = {
        tabId: `tab_${fileId}`,
        fileId: res.file.id,
        title: res.file.displayName,
        relativePath: res.file.relativePath,
        content: res.content,
        savedContent: res.content,
        isDirty: false,
        connectionId: connId,
        database: db,
        isExecuting: false,
        activeQueryId: null,
        queryResult: null,
        pendingEdits: {},
      };

      set((s) => ({
        tabs: [...s.tabs, tab],
        activeTabId: tab.tabId,
        statusMessage: `Opened ${res.file.displayName}`,
      }));

      if (connId && !get().schemas[schemaCacheKey(connId, db)]) {
        void get().refreshSchema(connId, false, db);
      }
    },

    openScratchTab: (opts) => {
      const activeTab = get().tabs.find((t) => t.tabId === get().activeTabId);
      const project = get().projects.find((p) => p.id === get().activeProjectId);
      const connId = opts?.connectionId ?? activeTab?.connectionId ?? project?.connections[0]?.id ?? null;
      const db = opts?.database ?? activeTab?.database ?? null;
      const title = opts?.title ?? `Console ${scratchCounter++}`;
      const content = opts?.content ?? `-- ${title}\nSELECT 1;\n`;

      const tab: EditorTab = {
        tabId: `scratch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        fileId: null,
        title,
        content,
        savedContent: content,
        isDirty: false,
        connectionId: connId,
        database: db,
        isExecuting: false,
        activeQueryId: null,
        queryResult: null,
        pendingEdits: {},
      };

      set((s) => ({
        tabs: [...s.tabs, tab],
        activeTabId: tab.tabId,
        statusMessage: `Opened ${title}`,
      }));
    },

    closeTab: (tabId) => {
      const { tabs, activeTabId } = get();
      const target = tabs.find((t) => t.tabId === tabId);
      if (!target) return;
      if (target.isDirty && !window.confirm(`Close "${target.title}" with unsaved changes?`)) {
        return;
      }

      const idx = tabs.findIndex((t) => t.tabId === tabId);
      const nextTabs = tabs.filter((t) => t.tabId !== tabId);
      let nextActive = activeTabId;
      if (activeTabId === tabId) {
        nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)]?.tabId ?? null;
      }
      set({ tabs: nextTabs, activeTabId: nextActive });
    },

    setActiveTab: (tabId) => set({ activeTabId: tabId }),

    createFile: async (displayName, folder, tags) => {
      const { activeProjectId, tabs, activeTabId } = get();
      if (!activeProjectId) return;
      const activeTab = tabs.find((t) => t.tabId === activeTabId);
      const res = await api.createSqlFile(activeProjectId, {
        displayName,
        defaultConnectionId: activeTab?.connectionId,
        defaultDatabase: activeTab?.database,
        folder: folder ?? null,
        tags: tags ?? [],
      });
      await get().reloadProjects();
      await get().openFile(activeProjectId, res.file.id);
      set({ statusMessage: `Created "${res.file.displayName}"` });
    },

    updateFileMeta: async (fileId, meta) => {
      const { activeProjectId } = get();
      if (!activeProjectId) return;
      const updated = await api.updateSqlFileMeta(activeProjectId, fileId, meta);
      await get().reloadProjects();
      set((s) => ({
        tabs: s.tabs.map((t) => (t.fileId === fileId ? { ...t, title: updated.displayName } : t)),
        statusMessage: `Updated "${updated.displayName}"`,
      }));
    },

    deleteFile: async (fileId, deleteFromDisk = false) => {
      const { activeProjectId, tabs, activeTabId } = get();
      if (!activeProjectId) return;
      await api.deleteSqlFile(activeProjectId, fileId, deleteFromDisk);
      await get().reloadProjects();
      const nextTabs = tabs.filter((t) => t.fileId !== fileId);
      const nextActive = nextTabs.some((t) => t.tabId === activeTabId)
        ? activeTabId
        : nextTabs[0]?.tabId ?? null;
      set({ tabs: nextTabs, activeTabId: nextActive, statusMessage: 'Deleted SQL file' });
    },

    setActiveTabContent: (sql) => {
      const { activeTabId } = get();
      if (!activeTabId) return;
      updateTab(activeTabId, (t) => ({ ...t, content: sql, isDirty: sql !== t.savedContent }));
    },

    setActiveTabConnection: (connectionId, database) => {
      const { activeTabId, projects, activeProjectId } = get();
      if (!activeTabId) return;
      const project = projects.find((p) => p.id === activeProjectId);
      const conn = project?.connections.find((c) => c.id === connectionId);
      const nextDb = database !== undefined ? database : (conn?.database ?? null);

      updateTab(activeTabId, (t) => ({ ...t, connectionId, database: nextDb }));
      if (connectionId) {
        if (!get().databasesByConn[connectionId]) {
          void get().loadDatabases(connectionId);
        }
        if (!get().schemas[schemaCacheKey(connectionId, nextDb)]) {
          void get().refreshSchema(connectionId, false, nextDb);
        }
      }
    },

    setActiveTabDatabase: (database) => {
      const { activeTabId, tabs } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      if (!tab) return;
      updateTab(tab.tabId, (t) => ({ ...t, database }));
      if (tab.connectionId && !get().schemas[schemaCacheKey(tab.connectionId, database)]) {
        void get().refreshSchema(tab.connectionId, false, database);
      }
    },

    saveActiveTab: async (trigger = 'save', label) => {
      const { activeProjectId, tabs, activeTabId } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      if (!activeProjectId || !tab) return;

      // Saving a scratch console promotes it to a named SQL file in the project
      if (!tab.fileId) {
        const name = window.prompt('Save scratch console as named SQL file:', tab.title);
        if (!name || !name.trim()) return;
        const created = await api.createSqlFile(activeProjectId, {
          displayName: name.trim(),
          defaultConnectionId: tab.connectionId,
          defaultDatabase: tab.database,
          initialContent: tab.content,
        });
        await get().reloadProjects();
        updateTab(tab.tabId, (t) => ({
          ...t,
          fileId: created.file.id,
          title: created.file.displayName,
          relativePath: created.file.relativePath,
          savedContent: created.content,
          isDirty: false,
        }));
        set({ statusMessage: `Saved console as "${created.file.displayName}"` });
        return;
      }

      const res = await api.saveSqlFile(activeProjectId, tab.fileId, tab.content, {
        defaultConnectionId: tab.connectionId,
        defaultDatabase: tab.database,
        trigger,
        label,
      });
      await get().reloadProjects();
      updateTab(tab.tabId, (t) => ({
        ...t,
        title: res.file.displayName,
        savedContent: res.content,
        isDirty: false,
      }));
      set({ statusMessage: `Saved "${res.file.displayName}" (snapshot recorded)` });
    },

    loadDatabases: async (connectionId) => {
      const { activeProjectId } = get();
      if (!activeProjectId) return [];
      try {
        const res = await api.listDatabases(activeProjectId, connectionId);
        set((s) => ({
          databasesByConn: { ...s.databasesByConn, [connectionId]: res.databases },
        }));
        return res.databases;
      } catch {
        return [];
      }
    },

    refreshSchema: async (connectionId, force = true, database = null) => {
      const { activeProjectId } = get();
      if (!activeProjectId) return;
      try {
        const schema = await api.getSchema(activeProjectId, connectionId, force, database);
        const key = schemaCacheKey(connectionId, database ?? schema.databaseName);
        const fallbackKey = schemaCacheKey(connectionId, database);
        set((s) => ({
          schemas: { ...s.schemas, [key]: schema, [fallbackKey]: schema },
          statusMessage: `Loaded ${schema.objects.length} objects from ${schema.databaseName}`,
        }));
      } catch (err) {
        set({ statusMessage: `Schema error: ${err instanceof Error ? err.message : String(err)}` });
      }
    },

    deleteConnection: async (connectionId) => {
      const { activeProjectId } = get();
      if (!activeProjectId) return;
      await api.deleteConnection(activeProjectId, connectionId);
      await get().reloadProjects();
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.connectionId === connectionId ? { ...t, connectionId: null, database: null } : t
        ),
        statusMessage: 'Connection deleted',
      }));
    },

    deleteSshProfile: async (sshProfileId) => {
      const { activeProjectId } = get();
      if (!activeProjectId) return;
      await api.deleteSshProfile(activeProjectId, sshProfileId);
      await get().reloadProjects();
      set({ statusMessage: 'SSH profile deleted' });
    },

    runActiveQuery: async (sqlOverride, targetOverride) => {
      const { activeProjectId, tabs, activeTabId } = get();
      let tab = tabs.find((t) => t.tabId === activeTabId);
      if (!activeProjectId) return;

      if (!tab) {
        get().openScratchTab({
          content: sqlOverride ?? 'SELECT 1;',
          connectionId: targetOverride?.connectionId ?? null,
          database: targetOverride?.database ?? null,
        });
        tab = get().tabs.find((t) => t.tabId === get().activeTabId);
        if (!tab) return;
      }

      const connectionId = targetOverride?.connectionId ?? tab.connectionId;
      const database = targetOverride !== undefined ? (targetOverride.database ?? null) : tab.database;
      if (!connectionId) {
        set({ statusMessage: 'Select a connection first.' });
        return;
      }

      const sql = (sqlOverride ?? tab.content).trim();
      if (!sql) return;

      const tabId = tab.tabId;
      updateTab(tabId, (t) => ({ ...t, isExecuting: true, pendingEdits: {} }));
      set({ statusMessage: 'Executing query...' });

      try {
        const result = await api.executeQuery(activeProjectId, connectionId, sql, tab.fileId, database);
        updateTab(tabId, (t) => ({
          ...t,
          isExecuting: false,
          activeQueryId: result.queryId,
          queryResult: result,
        }));
        set({
          statusMessage: result.error
            ? `Query error (${result.durationMs} ms)`
            : `${result.rows.length} rows in ${result.durationMs} ms${result.editability.editable ? ' · Grid Editable' : ''}`,
        });
      } catch (err) {
        updateTab(tabId, (t) => ({ ...t, isExecuting: false }));
        set({
          statusMessage: `Execution failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },

    cancelActiveQuery: async () => {
      const tab = get().tabs.find((t) => t.tabId === get().activeTabId);
      if (!tab?.activeQueryId) return;
      await api.cancelQuery(tab.activeQueryId);
      updateTab(tab.tabId, (t) => ({ ...t, isExecuting: false }));
      set({ statusMessage: 'Cancel requested' });
    },

    stageCellEdit: (rowIndex, columnName, originalValue, newValue) => {
      const { activeTabId } = get();
      if (!activeTabId) return;
      const key = `${rowIndex}::${columnName}`;
      updateTab(activeTabId, (t) => {
        const next = { ...t.pendingEdits };
        if (String(originalValue ?? '') === String(newValue ?? '')) {
          delete next[key];
        } else {
          next[key] = { rowIndex, columnName, originalValue, newValue };
        }
        return { ...t, pendingEdits: next };
      });
    },

    clearPendingEdits: () => {
      const { activeTabId } = get();
      if (!activeTabId) return;
      updateTab(activeTabId, (t) => ({ ...t, pendingEdits: {} }));
    },

    openHistoryModal: (fileId) => set({ historyFileId: fileId }),
    openConnectionModal: (editing = null) => set({ showConnectionModal: true, editingConnection: editing }),
    closeConnectionModal: () => set({ showConnectionModal: false, editingConnection: null }),
    setShowProjectModal: (open) => set({ showProjectModal: open }),
    setShowSshModal: (open) => set({ showSshModal: open }),
    setShowCommandPalette: (open) => set({ showCommandPalette: open }),
    setShowAiPanel: (open) => set({ showAiPanel: open }),
    setAiExposureMode: (mode) => set({ aiExposureMode: mode }),
    setStatusMessage: (msg) => set({ statusMessage: msg }),
  };
});
