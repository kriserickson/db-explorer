import { create } from 'zustand';
import {
  PROJECTLESS_WORKSPACE_KEY,
  clearRetainedSession,
  getTabHistoryFileId,
  installWorkspacePersistence,
  isTabBusy,
  restoreScratchTabs,
  restoreTabs,
} from './workspacePersistence';
export { PROJECTLESS_WORKSPACE_KEY, getTabHistoryFileId } from './workspacePersistence';
import { api } from '../api/client';
import type {
  AiExposureMode,
  ConnectionConfig,
  DatabaseSchemaResponse,
  ExecuteQueryResponse,
  ProjectManifest,
  PersistedEditorTab,
  PersistedLayoutState,
  PersistedPreferencesState,
  QueryPlanResponse,
  QueryRunItem,
  ResultFilter,
  SessionStatus,
} from '../api/types';
import { choiceDialog, confirmDialog, promptDialog } from './useDialogStore';
import { isTauriRuntime, pickFile } from '../utils/nativeDialogs';
import { buildPreviewTableSql, formatSqlQueryWithResult } from '../utils/sqlFormatting';
import { isMultiDatabaseKind } from '../utils/databaseVisibility';
import { parseSqlStatements } from '../utils/sqlStatements';
import { offerAzureFirewallRule, retryWithAzureFirewall } from '../utils/azureFirewall';
import type { AppearanceMode, ColorTheme } from '../utils/appearance';
import {
  DEFAULT_KEYBINDINGS,
  assignKeybinding,
  loadStoredKeybindings,
  saveStoredKeybindings,
  type KeybindingActionId,
  type KeybindingsMap,
} from '../utils/keybindings';

export type SettingsTab = 'general' | 'keybindings' | 'ai';
export type SqlFilesViewMode = 'list' | 'tree';

function readStoredPref<T>(key: string, fallback: T): T {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeStoredPref(key: string, value: unknown): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // Ignore storage quota or SSR errors
  }
}

export interface PendingCellEdit {
  rowIndex: number;
  columnName: string;
  originalValue: unknown;
  newValue: unknown;
}

export interface StagedInsertRow {
  insertId: string;
  values: Record<string, unknown>; // omitted key = DB default; explicit null = SQL NULL
}

export interface StagedResultChanges {
  edits: Record<string, PendingCellEdit>;
  inserts: StagedInsertRow[];
  deletes: number[];
}

export const EMPTY_STAGED_CHANGES: StagedResultChanges = {
  edits: {},
  inserts: [],
  deletes: [],
};

export interface ResultTarget {
  projectId: string;
  connectionId: string;
  database: string | null;
  sessionId?: string | null;
  sql: string;
  queryId: string;
  safeToRefresh: boolean;
  page?: number;
  pageSize?: number;
  sortColumn?: string | null;
  sortDirection?: 'asc' | 'desc' | null;
  canPageAndSort?: boolean;
  filters?: ResultFilter[];
}

export interface AiFixRequestSnapshot {
  prompt: string;
  projectId: string;
  connectionId: string | null;
  database: string | null;
  sql: string;
  errorMessage: string;
  nonce: number;
}

export type BottomPanelTab = 'results' | 'plan' | 'history';
export type QueryHistoryScope = 'tab' | 'all';
const QUERY_HISTORY_LIMIT = 100;
let queryRunsRequestGeneration = 0;

export interface TabExplainPlan {
  sql: string;
  connectionId: string;
  database: string | null;
  loading: boolean;
  plan: QueryPlanResponse | null;
  error: string | null;
  requestNonce: number;
}

export interface EditorTab {
  isPinned?: boolean;
  externalHistoryKey?: string | null;
  tabId: string;
  sessionId?: string;
  sessionStatus?: SessionStatus | null;
  selectedStatementIndices?: number[];
  fileId: string | null; // null = scratch console or external SQL file
  refreshSchemaAfterRun?: boolean;
  externalPath?: string | null; // non-null when opened directly from disk outside project
  title: string;
  relativePath?: string;
  content: string;
  savedContent: string;
  isDirty: boolean;
  connectionId: string | null;
  database: string | null;
  isExecuting: boolean;
  pendingSessionOps?: number;
  isResettingSession?: boolean;
  activeQueryId: string | null;
  historyQueryIds?: string[];
  historyScope?: QueryHistoryScope;
  queryResult: ExecuteQueryResponse | null;
  resultTarget: ResultTarget | null;
  resultStale: boolean;
  activeResultSetIndex: number;
  stagedByResult: Record<string, StagedResultChanges>; // key: `${queryId}::${resultSetIndex}`
  explainPlan?: TabExplainPlan | null;
  bottomTab?: BottomPanelTab;
}

export function getQueryHistoryRuns(runs: QueryRunItem[], tab: EditorTab | null) {
  if (!tab) return [];
  if (tab.historyScope === 'all') return runs;
  // A saved console also owns its earlier scratch runs, which have no file ID.
  const ids = new Set(tab.historyQueryIds);
  const historyId = getTabHistoryFileId(tab);
  return runs.filter((run) => (historyId != null && run.fileId === historyId) || ids.has(run.id));
}

function queryAttempt(tab: EditorTab, queryId: string) {
  return {
    activeQueryId: queryId,
    historyQueryIds: [...(tab.historyQueryIds ?? []), queryId],
  };
}

export function generateSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `sess_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function schemaCacheKey(connectionId: string, database?: string | null): string {
  return `${connectionId}::${database ?? ''}`;
}

export function stagedResultKey(queryId: string, resultSetIndex: number): string {
  return `${queryId}::${resultSetIndex}`;
}

function generateQueryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `q_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `q_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

let scratchCounter = 1;
let explainNonce = 1;
const explainAbortByTab = new Map<string, AbortController>();

let bootstrapPromise: Promise<void> | null = null;

const defaultLayout: PersistedLayoutState = {
  showLeftSidebar: true, showBottomPanel: true, showAiPanel: false, showEditorToolbar: true,
  sidebarWidth: 290, aiWidth: 330, editorHeight: 340,
};

function restorePreferences(prefs: PersistedPreferencesState) {
  const { keybindings, colorTheme, ...other } = prefs;
  const bindings = keybindings ? { ...DEFAULT_KEYBINDINGS, ...keybindings } : undefined;
  if (bindings) saveStoredKeybindings(bindings);
  const restored = {
    ...other,
    ...(colorTheme === 'blue' || colorTheme === 'teal' || colorTheme === 'violet'
      ? { colorTheme: colorTheme as ColorTheme } : {}),
  };
  for (const [key, value] of Object.entries(restored)) writeStoredPref(`dbexplorer.${key}`, value);
  return { ...restored, ...(bindings && { keybindings: bindings }) };
}

export interface HistoryTarget {
  projectId: string;
  fileId: string;
  tabId?: string | null;
  title: string;
  isTrackedFile: boolean;
}

export function tabHistoryTarget(projectId: string, tab: EditorTab): HistoryTarget | null {
  const fileId = getTabHistoryFileId(tab);
  if (!fileId) return null;
  return { projectId, fileId, tabId: tab.tabId, title: tab.title, isTrackedFile: !!tab.fileId };
}

export interface WorkspaceState extends PersistedLayoutState {
  workspaceHydrated: boolean;
  workspaceRevision: number;
  preservedTabsByProject: Record<string, PersistedEditorTab[]>;
  historyTarget: HistoryTarget | null;
  revealedFileRequest: { fileId: string; nonce: number } | null;
  revealFileInExplorer: (fileId: string) => void;
  setShowEditorToolbar: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setAiWidth: (width: number) => void;
  setEditorHeight: (height: number) => void;
  togglePinTab: (tabId: string) => void;
  closeOtherTabs: (tabId: string) => Promise<void>;
  closeTabsToRight: (tabId: string) => Promise<void>;
  closeSavedTabs: () => Promise<void>;
  closeAllTabs: () => Promise<void>;
  saveTab: (tabId: string, trigger?: string, label?: string) => Promise<void>;
  formatTabSql: (tabId: string) => void;
  setTabConnection: (tabId: string, connectionId: string | null, database?: string | null) => void;
  setTabDatabase: (tabId: string, database: string | null) => void;
  resetTabSession: (tabIdOverride?: string) => Promise<void>;
  projects: ProjectManifest[];
  activeProjectId: string | null;
  tabs: EditorTab[];
  activeTabId: string | null;
  tabsByProject: Record<string, EditorTab[]>;
  activeTabIdByProject: Record<string, string | null>;
  databasesByConn: Record<string, string[]>;
  schemas: Record<string, DatabaseSchemaResponse>;
  queryRuns: QueryRunItem[];
  historyFileId: string | null;
  showConnectionModal: boolean;
  editingConnection: ConnectionConfig | null;
  showProjectModal: boolean;
  showSshModal: boolean;
  editingSshProfileId: string | null;
  showCommandPalette: boolean;
  showSettingsModal: boolean;
  settingsTab: SettingsTab;
  showAiSettingsModal: boolean;
  helpDialog: 'help' | 'updates' | null;
  sqlFilesViewMode: SqlFilesViewMode;
  appearanceMode: AppearanceMode;
  colorTheme: ColorTheme;
  setAppearance: (mode: AppearanceMode, theme: ColorTheme) => void;
  editorFontSize: number;
  editorWordWrap: boolean;
  editorMinimap: boolean;
  tablesCollapsedByDefault: boolean;
  keybindings: KeybindingsMap;
  gridPageSize: number;
  pendingAiDiff: {
    projectId: string;
    tabId: string;
    fileId: string | null;
    title: string;
    originalSql: string;
    proposedSql: string;
  } | null;
  pendingAiFixPrompt: AiFixRequestSnapshot | null;
  aiEndpointScopeKey: string;
  aiExposureMode: AiExposureMode;
  bootstrapCompleted: boolean;
  engineError: string | null;
  statusMessage: string;

  bootstrap: () => Promise<void>;
  reloadProjects: () => Promise<ProjectManifest[]>;
  selectProject: (projectId: string) => Promise<void>;
  renameProject: (projectId: string, name: string) => Promise<void>;
  removeProjectState: (projectId: string) => void;

  // Tabs & SQL Files
  openFile: (projectId: string, fileId: string) => Promise<void>;
  openScratchTab: (opts?: {
    title?: string;
    content?: string;
    connectionId?: string | null;
    database?: string | null;
    externalPath?: string | null;
    externalHistoryKey?: string | null;
    projectId?: string | null;
    refreshSchemaAfterRun?: boolean;
  }) => void;
  openTableRows: (connection: ConnectionConfig, database: string | null, schema: string, table: string) => Promise<void>;
  promptNewSqlFile: () => Promise<void>;
  openSqlFileFromDisk: (explicitPath?: string) => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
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
  formatActiveSql: () => void;
  saveActiveTab: (trigger?: string, label?: string) => Promise<void>;

  // Connections, Databases & Schema
  loadDatabases: (connectionId: string) => Promise<string[]>;
  refreshSchema: (connectionId: string, force?: boolean, database?: string | null) => Promise<void>;
  updateConnectionVisibleDatabases: (connectionId: string, visibleDatabases: string[] | null) => Promise<void>;
  duplicateConnection: (connectionId: string) => Promise<ConnectionConfig | null>;
  deleteConnection: (connectionId: string) => Promise<void>;
  deleteSshProfile: (sshProfileId: string) => Promise<void>;

  // Query Execution, Sessions, Transactions, History & Grid Edits (scoped by queryId + resultSetIndex)
  runActiveQuery: (sqlOverride?: string, targetOverride?: { connectionId: string; database?: string | null; filters?: ResultFilter[] }) => Promise<void>;
  rerunTabQuery: (projectId: string, tabId: string, target: ResultTarget) => Promise<void>;
  goToResultPage: (page: number) => Promise<void>;
  setGridPageSize: (pageSize: number) => Promise<void>;
  filterActiveResult: (filters: ResultFilter[]) => Promise<void>;
  sortActiveResult: (columnName: string | null, direction: 'asc' | 'desc' | null) => Promise<void>;
  cancelActiveQuery: (tabIdOverride?: string) => Promise<void>;
  executeTabTransactionAction: (
    action: 'begin' | 'commit' | 'rollback' | 'set_autocommit',
    autoCommit?: boolean,
    tabIdOverride?: string
  ) => Promise<void>;
  updateTabSessionStatus: (projectId: string, tabId: string, session: SessionStatus) => void;
  beginTabSessionOp: (projectId: string, tabId: string) => void;
  endTabSessionOp: (projectId: string, tabId: string) => void;
  resetActiveTabSession: () => Promise<void>;
  toggleTabStatementSelection: (tabId: string, statementIndex: number, rangeAnchorIndex?: number | null) => void;
  setTabSelectedStatements: (tabId: string, indices: number[]) => void;
  clearTabSelectedStatements: (tabId: string) => void;
  loadQueryRuns: () => Promise<void>;
  setActiveHistoryScope: (scope: QueryHistoryScope) => void;
  setActiveResultSetIndex: (index: number) => void;
  setActiveBottomTab: (tab: BottomPanelTab) => void;
  explainActiveStatement: (sql: string) => Promise<void>;
  clearActiveExplainPlan: () => void;
  stageCellEdit: (rowIndex: number, columnName: string, originalValue: unknown, newValue: unknown) => void;
  addPendingInsertRow: () => void;
  updatePendingInsertCell: (insertId: string, columnName: string, value: unknown) => void;
  unsetPendingInsertCell: (insertId: string, columnName: string) => void;
  removePendingInsertRow: (insertId: string) => void;
  togglePendingDeleteRow: (rowIndex: number) => void;
  clearPendingEdits: () => void;
  clearPendingEditsForResult: (projectId: string, tabId: string, queryId: string, resultSetIndex: number) => void;
  markDatabaseResultsStale: (projectId: string, connection: ConnectionConfig, database: string | null) => void;
  markResultStale: (projectId: string, tabId: string, queryId: string) => void;

  // Modals & UI
  openHistoryModal: (fileId: string | HistoryTarget | null) => void;
  openConnectionModal: (editing?: ConnectionConfig | null) => void;
  closeConnectionModal: () => void;
  setShowProjectModal: (open: boolean) => void;
  setShowSshModal: (open: boolean, profileId?: string | null) => void;
  setShowCommandPalette: (open: boolean) => void;
  setShowLeftSidebar: (open: boolean) => void;
  setShowBottomPanel: (open: boolean) => void;
  setShowAiPanel: (open: boolean) => void;
  resetLayout: () => void;
  openSettingsModal: (tab?: SettingsTab) => void;
  closeSettingsModal: () => void;
  setShowAiSettingsModal: (open: boolean) => void;
  openHelpModal: (dialog: 'help' | 'updates') => void;
  closeHelpModal: () => void;
  setSqlFilesViewMode: (mode: SqlFilesViewMode) => void;
  setEditorSettings: (
    patch: Partial<{
      editorFontSize: number;
      editorWordWrap: boolean;
      editorMinimap: boolean;
      tablesCollapsedByDefault: boolean;
    }>
  ) => void;
  setKeybinding: (actionId: KeybindingActionId, binding: string) => void;
  resetKeybinding: (actionId: KeybindingActionId) => void;
  resetAllKeybindings: () => void;
  openAiDiffModal: (proposedSql: string) => void;
  closeAiDiffModal: () => void;
  applyAiSqlToTab: (projectId: string, tabId: string, proposedSql: string) => Promise<boolean>;
  requestAiFixForError: (snapshot: Omit<AiFixRequestSnapshot, 'prompt' | 'nonce'>) => void;
  consumePendingAiFixPrompt: () => void;
  setAiEndpointScopeKey: (scopeKey: string) => void;
  createManualCheckpoint: (target?: string | { tabId?: string; fileId?: string } | null) => Promise<void>;
  setAiExposureMode: (mode: AiExposureMode) => void;
  setStatusMessage: (msg: string) => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => {
  let selectionGeneration = 0;
  const updateTab = (tabId: string, updater: (t: EditorTab) => EditorTab) => {
    set((s) => {
      const nextTabs = s.tabs.map((t) => (t.tabId === tabId ? updater(t) : t));
      return {
        tabs: nextTabs,
        tabsByProject: s.activeProjectId
          ? { ...s.tabsByProject, [s.activeProjectId]: nextTabs }
          : s.tabsByProject,
      };
    });
  };

  const updateProjectTab = (projectId: string, tabId: string, updater: (t: EditorTab) => EditorTab) => {
    set((s) => {
      if (s.activeProjectId === projectId) {
        const nextTabs = s.tabs.map((t) => (t.tabId === tabId ? updater(t) : t));
        return {
          tabs: nextTabs,
          tabsByProject: { ...s.tabsByProject, [projectId]: nextTabs },
        };
      }
      const stored = s.tabsByProject[projectId];
      if (!stored) return s;
      return {
        tabsByProject: {
          ...s.tabsByProject,
          [projectId]: stored.map((t) => (t.tabId === tabId ? updater(t) : t)),
        },
      };
    });
  };

  const closeMatching = async (matches: (tab: EditorTab, index: number) => boolean, bulk = true) => {
    const { activeProjectId, tabs } = get();
    const candidates = tabs.filter((tab, index) => (!bulk || !tab.isPinned) && matches(tab, index));
    if (!candidates.length) return;
    const transactions = candidates.filter((tab) => tab.sessionStatus?.inTransaction);
    const executing = candidates.filter((tab) => isTabBusy(tab));
    const unsaved = candidates.filter((tab) => tab.isDirty || (bulk && !tab.fileId && !tab.externalPath));
    const summarize = (group: EditorTab[]) => group.map((tab) => tab.title).join(', ');
    if (transactions.length || executing.length || unsaved.length) {
      const single = candidates.length === 1;
      const confirmed = await confirmDialog({
        title: transactions.length
          ? (single ? 'Close Tab with Uncommitted Transaction?' : 'Close Tabs with Uncommitted Transactions?')
          : executing.length
            ? (single ? 'Close Tab with Running Operation?' : 'Close Tabs with Running Operations?')
            : (single ? 'Close Unsaved Tab?' : 'Close Unsaved Tabs?'),
        message: [
          transactions.length && `Roll back ${transactions.length} transaction(s) in ${summarize(transactions)}.`,
          executing.length && `Cancel ${executing.length} in-flight operation(s) in ${summarize(executing)}.`,
          unsaved.length && `Discard ${unsaved.length} unsaved buffer(s) in ${summarize(unsaved)}.`,
        ].filter(Boolean).join('\n'),
        confirmLabel: transactions.length ? 'Rollback & Close' : executing.length ? 'Cancel & Close' : 'Discard & Close',
        destructive: true,
      });
      if (!confirmed || get().activeProjectId !== activeProjectId) return;
    }
    const confirmedById = new Map(
      candidates.map((tab) => [
        tab.tabId,
        {
          content: tab.content,
          isDirty: tab.isDirty,
          inTx: Boolean(tab.sessionStatus?.inTransaction),
          wasBusy: isTabBusy(tab),
        },
      ])
    );
    await flushDrafts();
    const current = get();
    if (current.activeProjectId !== activeProjectId) return;
    const closing = current.tabs.filter((tab, index) => {
      const snap = confirmedById.get(tab.tabId);
      if (!snap || (bulk && tab.isPinned) || !matches(tab, index)) return false;
      if (tab.content !== snap.content) return false;
      if (tab.isDirty && !snap.isDirty) return false;
      if (tab.sessionStatus?.inTransaction && !snap.inTx) return false;
      if (isTabBusy(tab) && !snap.wasBusy) return false;
      return true;
    });
    if (!closing.length) return;
    for (const tab of closing) {
      if (activeProjectId) clearRetainedSession(activeProjectId, tab.tabId);
      if (tab.sessionId) void api.closeSession?.(tab.sessionId).catch(() => {});
    }
    const remaining = current.tabs.filter((tab) => !closing.includes(tab));
    const index = current.tabs.findIndex((tab) => tab.tabId === current.activeTabId);
    const next = current.tabs.slice(index).find((tab) => !closing.includes(tab)) ?? remaining.at(-1);
    const activeTabId = next?.tabId ?? null;
    const nextTabsByProject = { ...current.tabsByProject };
    const nextActiveByProject = { ...current.activeTabIdByProject };
    const nextPreserved = { ...current.preservedTabsByProject };
    if (activeProjectId) {
      nextTabsByProject[activeProjectId] = remaining;
      nextActiveByProject[activeProjectId] = activeTabId;
    } else {
      nextTabsByProject[PROJECTLESS_WORKSPACE_KEY] = remaining;
      delete nextPreserved[PROJECTLESS_WORKSPACE_KEY];
      nextActiveByProject[PROJECTLESS_WORKSPACE_KEY] = activeTabId;
    }
    set({
      tabs: remaining,
      activeTabId,
      tabsByProject: nextTabsByProject,
      activeTabIdByProject: nextActiveByProject,
      preservedTabsByProject: nextPreserved,
    });
  };

  const mutateActiveStaged = (updater: (cur: StagedResultChanges) => StagedResultChanges) => {
    const { activeTabId } = get();
    if (!activeTabId) return;
    updateTab(activeTabId, (t) => {
      // Never allow staging changes while a replacement query is executing or when no result is bound
      if (t.isExecuting || !t.resultTarget) return t;
      const key = stagedResultKey(t.resultTarget.queryId, t.activeResultSetIndex);
      const cur = t.stagedByResult[key] ?? EMPTY_STAGED_CHANGES;
      const next = updater(cur);
      return {
        ...t,
        stagedByResult: { ...t.stagedByResult, [key]: next },
      };
    });
  };

  const executeForTab = async (
    projectId: string,
    tabId: string,
    fileId: string | null,
    connectionId: string,
    database: string | null,
    sql: string,
    queryOpts?: {
      page?: number;
      pageSize?: number;
      sortColumn?: string | null;
      sortDirection?: 'asc' | 'desc' | null;
      sessionId?: string | null;
      filters?: ResultFilter[];
      preserveResultOnError?: boolean;
      recordHistory?: boolean;
    }
  ) => {
    let queryId = generateQueryId();
    const page = Math.max(1, queryOpts?.page ?? 1);
    const pageSize = queryOpts?.pageSize ?? get().gridPageSize;
    const sortColumn = queryOpts?.sortColumn ?? null;
    const sortDirection = sortColumn ? (queryOpts?.sortDirection ?? 'asc') : null;

    const currentTabs = get().activeProjectId === projectId ? get().tabs : (get().tabsByProject[projectId] ?? []);
    const targetTab = currentTabs.find((t) => t.tabId === tabId);
    if (targetTab?.isResettingSession) return;
    const kind = get().projects.find((project) => project.id === projectId)
      ?.connections.find((connection) => connection.id === connectionId)?.kind;
    const isTabTarget = Boolean(
      targetTab &&
      targetTab.connectionId === connectionId &&
      (targetTab.database ?? null) === (database ?? null)
    );
    const sessionId =
      queryOpts?.sessionId !== undefined
        ? queryOpts.sessionId
        : isTabTarget
          ? (targetTab?.sessionId ?? tabId)
          : null;
    const ownsTabSession = Boolean(
      sessionId &&
      targetTab &&
      sessionId === (targetTab.sessionId ?? targetTab.tabId)
    );

    updateProjectTab(projectId, tabId, (t) => ({
      ...t,
      sessionId: ownsTabSession ? (t.sessionId ?? sessionId ?? undefined) : t.sessionId,
      isExecuting: true,
      ...queryAttempt(t, queryId),
      resultStale: false,
      stagedByResult: {},
      bottomTab: 'results',
    }));
    set({ statusMessage: 'Executing query...' });

    try {
      const resolvedHistoryId = queryOpts?.recordHistory === false
        ? null
        : (targetTab ? getTabHistoryFileId(targetTab) : fileId);
      const execute = () => api.executeQuery(projectId, connectionId, sql, fileId, database, queryId, {
        page,
        pageSize,
        sortColumn,
        sortDirection,
        sessionId,
        ...(resolvedHistoryId && resolvedHistoryId !== fileId ? { historyFileId: resolvedHistoryId } : {}),
        ...(queryOpts?.filters !== undefined ? { filters: queryOpts.filters } : {}),
      });
      let result = await execute();
      if (result.azureFirewall && await offerAzureFirewallRule(result.azureFirewall)) {
        const state = get();
        const tab = (state.activeProjectId === projectId ? state.tabs : state.tabsByProject[projectId])
          ?.find((item) => item.tabId === tabId);
        if (tab?.activeQueryId === queryId && tab.isExecuting) {
          queryId = generateQueryId();
          updateProjectTab(projectId, tabId, (item) => ({ ...item, ...queryAttempt(item, queryId) }));
          result = await execute();
        }
      }
      if (get().activeProjectId === projectId) void get().loadQueryRuns();
      if (result.error && queryOpts?.preserveResultOnError) {
        updateProjectTab(projectId, tabId, (tab) => tab.activeQueryId === queryId
          ? { ...tab, isExecuting: false, activeQueryId: targetTab?.activeQueryId ?? null } : tab);
        set({ statusMessage: result.error });
        return;
      }
      const setCount = result.resultSets?.length ?? 1;
      const liveDatabase = ownsTabSession && kind && isMultiDatabaseKind(kind)
        ? (result.session?.database ?? database)
        : database;
      const target: ResultTarget = {
        projectId,
        connectionId,
        database: liveDatabase,
        sessionId,
        sql,
        queryId: result.queryId,
        safeToRefresh: Boolean(result.safeToRefresh),
        page: result.page ?? page,
        pageSize: result.pageSize ?? pageSize,
        sortColumn: result.sortColumn ?? null,
        sortDirection: result.sortDirection ?? null,
        canPageAndSort: Boolean(result.canPageAndSort),
        filters: queryOpts?.filters,
      };
      updateProjectTab(projectId, tabId, (t) => {
        if (t.activeQueryId !== queryId) return t;
        const sessionStillMatches = Boolean(ownsTabSession && (t.sessionId ?? t.tabId) === sessionId);
        return {
          ...t,
          isExecuting: false,
          database: sessionStillMatches ? liveDatabase : t.database,
          sessionStatus: sessionStillMatches ? (result.session ?? t.sessionStatus ?? null) : t.sessionStatus,
          queryResult: result,
          resultTarget: target,
          resultStale: false,
          activeResultSetIndex: 0,
          stagedByResult: {},
        };
      });
      if (liveDatabase && liveDatabase !== database && !get().schemas[schemaCacheKey(connectionId, liveDatabase)]) {
        void get().refreshSchema(connectionId, false, liveDatabase);
      }
      if (get().activeProjectId === projectId) {
        if (!result.error && targetTab?.refreshSchemaAfterRun &&
            get().tabs.some((tab) => tab.tabId === tabId && tab.activeQueryId === queryId)) {
          const changesSchema = parseSqlStatements(sql, kind).some(({ sql: statement }) =>
            /^(?:CREATE|ALTER|DROP|RENAME)\b|^EXEC(?:UTE)?\s+(?:sys\.)?sp_rename\b/i.test(statement));
          if (changesSchema) void get().refreshSchema(connectionId, true, liveDatabase);
        }
      }
      const txSuffix = ownsTabSession
        ? result.session?.transactionAborted
          ? ' · TX ABORTED (ROLLBACK required)'
          : result.session?.inTransaction
            ? ' · IN TRANSACTION'
            : ''
        : '';
      set({
        statusMessage: result.error
          ? `Query error (${result.durationMs} ms)${txSuffix}`
          : `${result.rows.length} rows${result.hasMore ? '+' : ''}${setCount > 1 ? ` (${setCount} result sets)` : ''} in ${result.durationMs} ms${result.editability.editable ? ' · Grid Editable' : ''}${txSuffix}`,
      });
    } catch (err) {
      updateProjectTab(projectId, tabId, (t) =>
        t.activeQueryId === queryId
          ? { ...t, isExecuting: false, activeQueryId: queryOpts?.preserveResultOnError ? (targetTab?.activeQueryId ?? null) : t.activeQueryId }
          : t
      );
      set({
        statusMessage: `Execution failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  return {
    projects: [],
    activeProjectId: null,
    tabs: [],
    activeTabId: null,
    tabsByProject: {},
    activeTabIdByProject: {},
    databasesByConn: {},
    schemas: {},
    queryRuns: [],
    historyFileId: null,
    showConnectionModal: false,
    editingConnection: null,
    showProjectModal: false,
    showSshModal: false,
    editingSshProfileId: null,
    showCommandPalette: false,
    ...defaultLayout,
    showEditorToolbar: readStoredPref('dbexplorer.showEditorToolbar', true),
    workspaceHydrated: false,
    workspaceRevision: 0,
    preservedTabsByProject: {},
    historyTarget: null,
    revealedFileRequest: null,
    showSettingsModal: false,
    settingsTab: 'general',
    showAiSettingsModal: false,
    helpDialog: null,
    sqlFilesViewMode: readStoredPref<SqlFilesViewMode>('dbexplorer.sqlFilesViewMode', 'list'),
    appearanceMode: readStoredPref<AppearanceMode>('dbexplorer.appearanceMode', 'system'),
    colorTheme: readStoredPref<ColorTheme>('dbexplorer.colorTheme', 'blue'),
    setAppearance: (appearanceMode, colorTheme) => {
      writeStoredPref('dbexplorer.appearanceMode', appearanceMode);
      writeStoredPref('dbexplorer.colorTheme', colorTheme);
      set({ appearanceMode, colorTheme });
    },
    editorFontSize: readStoredPref<number>('dbexplorer.editorFontSize', 13),
    editorWordWrap: readStoredPref<boolean>('dbexplorer.editorWordWrap', false),
    editorMinimap: readStoredPref<boolean>('dbexplorer.editorMinimap', false),
    tablesCollapsedByDefault: readStoredPref<boolean>('dbexplorer.tablesCollapsedByDefault', true),
    keybindings: loadStoredKeybindings(),
    gridPageSize: readStoredPref<number>('dbexplorer.gridPageSize', 100),
    pendingAiDiff: null,
    pendingAiFixPrompt: null,
    aiEndpointScopeKey: 'default',
    aiExposureMode: 'SchemaOnly',
    bootstrapCompleted: false,
    engineError: null,
    statusMessage: 'Connecting to C# engine...',

    bootstrap: () => {
      if (bootstrapPromise) return bootstrapPromise;
      bootstrapPromise = (async () => {
        set({ workspaceHydrated: false });
        try {
          const [projects, aiSettings, envelope] = await Promise.all([
            api.listProjects(), api.getAiSettings().catch(() => null), api.getWorkspaceState?.(),
          ]);
          const current = get();
          const saved = envelope?.state;
          const live = current.tabs.length > 0 || Object.values(current.tabsByProject).some((tabs) => tabs.length);
          const restore = saved && !live;
          const preservedTabsByProject = { ...saved?.tabsByProject, ...current.preservedTabsByProject };
          if (live) {
            for (const id of Object.keys(current.tabsByProject)) delete preservedTabsByProject[id];
            if (current.activeProjectId) delete preservedTabsByProject[current.activeProjectId];
          }
          for (const tab of Object.values(preservedTabsByProject).flat()) {
            const number = /^Console (\d+)$/.exec(tab.title);
            if (number) scratchCounter = Math.max(scratchCounter, Number(number[1]) + 1);
          }
          if (restore && saved.layout) writeStoredPref('dbexplorer.showEditorToolbar', saved.layout.showEditorToolbar);
          set({
            projects, preservedTabsByProject, workspaceRevision: envelope?.revision ?? 0,
            ...(restore ? {
              ...saved.layout, ...restorePreferences(saved.preferences ?? {}),
              tabsByProject: {}, activeProjectId: null, activeTabId: null,
              activeTabIdByProject: saved.activeTabIdByProject,
            } : { activeTabIdByProject: { ...saved?.activeTabIdByProject, ...current.activeTabIdByProject } }),
            aiEndpointScopeKey: aiSettings
              ? `${aiSettings.provider}::${aiSettings.boundOrigin ?? aiSettings.baseUrl ?? ''}` : 'default',
            engineError: null, statusMessage: 'Engine ready',
          });
          if (projects.length) {
            const id = restore ? saved.activeProjectId : current.activeProjectId;
            await get().selectProject(projects.find((p) => p.id === id)?.id ?? projects[0].id);
          } else {
            const restoredScratch =
              restore && preservedTabsByProject[PROJECTLESS_WORKSPACE_KEY]?.length
                ? restoreScratchTabs(preservedTabsByProject[PROJECTLESS_WORKSPACE_KEY], generateSessionId)
                : null;
            const nextPreserved = { ...preservedTabsByProject };
            if (restoredScratch) delete nextPreserved[PROJECTLESS_WORKSPACE_KEY];
            const nextTabs = restoredScratch ?? (live && !current.activeProjectId ? current.tabs : []);
            const savedActiveScratch = saved?.activeTabIdByProject?.[PROJECTLESS_WORKSPACE_KEY] ?? null;
            const nextActive = restoredScratch
              ? (restoredScratch.find((t) => t.tabId === savedActiveScratch)?.tabId ?? restoredScratch[0]?.tabId ?? null)
              : (live && !current.activeProjectId ? current.activeTabId : null);
            set({
              activeProjectId: null,
              preservedTabsByProject: nextPreserved,
              tabs: nextTabs,
              activeTabId: nextActive,
              queryRuns: [],
              showProjectModal: true, showConnectionModal: false, showSshModal: false,
              statusMessage: 'No project open — create or open a project to get started.',
            });
          }
          set({ workspaceHydrated: true, bootstrapCompleted: true });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          set((s) => ({
            bootstrapCompleted: true, workspaceHydrated: false, engineError: message,
            showProjectModal: s.projects.length === 0 || s.showProjectModal,
            statusMessage: `Workspace initialization failed: ${message}`,
          }));
        }
      })().finally(() => { bootstrapPromise = null; });
      return bootstrapPromise;
    },

    reloadProjects: async () => {
      const projects = await api.listProjects();
      if (projects.length === 0) {
        set((s) => {
          const keepLiveScratch = s.activeProjectId === null && s.tabs.length > 0;
          const savedScratch = s.tabsByProject[PROJECTLESS_WORKSPACE_KEY]
            ?? (s.preservedTabsByProject[PROJECTLESS_WORKSPACE_KEY]?.length
              ? restoreScratchTabs(s.preservedTabsByProject[PROJECTLESS_WORKSPACE_KEY], generateSessionId)
              : null);
          const nextTabsByProject = { ...s.tabsByProject };
          delete nextTabsByProject[PROJECTLESS_WORKSPACE_KEY];
          const nextPreserved = { ...s.preservedTabsByProject };
          delete nextPreserved[PROJECTLESS_WORKSPACE_KEY];
          const nextTabs = keepLiveScratch ? s.tabs : (savedScratch ?? []);
          const savedActive = s.activeTabIdByProject[PROJECTLESS_WORKSPACE_KEY] ?? null;
          const nextActive = keepLiveScratch
            ? s.activeTabId
            : (nextTabs.find((t) => t.tabId === savedActive)?.tabId ?? nextTabs[0]?.tabId ?? null);
          return {
            projects: [],
            activeProjectId: null,
            tabsByProject: nextTabsByProject,
            preservedTabsByProject: nextPreserved,
            tabs: nextTabs,
            activeTabId: nextActive,
            queryRuns: [],
            engineError: null,
            showProjectModal: true,
            showConnectionModal: false,
            showSshModal: false,
          };
        });
      } else {
        set({ projects, engineError: null });
      }
      return projects;
    },

    selectProject: async (projectId) => {
      let state = get();
      const project = state.projects.find((p) => p.id === projectId);
      if (!project) return;
      if (state.activeProjectId === projectId && state.tabs.length > 0) {
        selectionGeneration++;
        return;
      }

      const selection = ++selectionGeneration;
      let restored: Awaited<ReturnType<typeof restoreTabs>> | undefined;
      let mergedDeferredTabs: EditorTab[] | undefined;
      let mergedDeferredNotices: string[] = [];
      let mergedDeferredActive: string | null | undefined;
      while (true) {
        const saved = state.preservedTabsByProject[projectId];
        if (saved) {
          try {
            restored = await restoreTabs(project, saved, generateSessionId);
          } catch (error) {
            if (!get().workspaceHydrated) throw error;
            set({ statusMessage: `Could not restore ${project.name}: ${error}` });
            return;
          }
          if (selection !== selectionGeneration) return;
          state = get();
          if (state.preservedTabsByProject[projectId] === saved) break;
          restored = undefined;
          continue;
        }
        const deferred = state.tabsByProject[projectId] ? peekDeferredRemote(projectId) : undefined;
        if (deferred) {
          let remoteRestored: Awaited<ReturnType<typeof restoreTabs>>;
          try {
            remoteRestored = await restoreTabs(project, deferred.reconciledRemote, generateSessionId);
          } catch (error) {
            if (!get().workspaceHydrated) throw error;
            set({ statusMessage: `Could not restore ${project.name}: ${error}` });
            return;
          }
          if (selection !== selectionGeneration) return;
          state = get();
          if (peekDeferredRemote(projectId) !== deferred || state.preservedTabsByProject[projectId]) {
            continue;
          }
          const latestLive = state.tabsByProject[projectId] ?? [];
          const latestLiveById = new Map(latestLive.map((t) => [t.tabId, t]));
          const restoredById = new Map(remoteRestored.tabs.map((t) => [t.tabId, t]));
          const merged: EditorTab[] = [];
          const seen = new Set<string>();
          for (const item of deferred.reconciledRemote) {
            const live = latestLiveById.get(item.tabId);
            const r = restoredById.get(item.tabId);
            if (live && (isTabBusy(live) || live.sessionStatus?.inTransaction)) {
              if (r) {
                const mergedHistoryIds = Array.from(
                  new Set([...(r.historyQueryIds ?? []), ...(live.historyQueryIds ?? [])])
                );
                merged.push({
                  ...r,
                  connectionId: live.connectionId,
                  database: live.database,
                  sessionId: live.sessionId,
                  sessionStatus: live.sessionStatus,
                  isExecuting: live.isExecuting,
                  pendingSessionOps: live.pendingSessionOps,
                  isResettingSession: live.isResettingSession,
                  activeQueryId: live.activeQueryId,
                  queryResult: live.queryResult,
                  resultTarget: live.resultTarget,
                  resultStale: live.resultStale,
                  activeResultSetIndex: live.activeResultSetIndex,
                  stagedByResult: live.stagedByResult,
                  explainPlan: live.explainPlan,
                  historyQueryIds: mergedHistoryIds,
                });
              } else {
                merged.push(live);
              }
              seen.add(item.tabId);
              continue;
            }
            if (r) {
              merged.push(r);
              seen.add(item.tabId);
            }
          }
          for (const live of latestLive) {
            if (!seen.has(live.tabId) && (isTabBusy(live) || live.sessionStatus?.inTransaction)) {
              merged.push(live);
            }
          }
          remoteRestored.consumeRetainedSessions();
          clearDeferredRemote(projectId);
          acknowledgeRestoredProject(projectId, merged);
          mergedDeferredTabs = merged;
          mergedDeferredNotices = remoteRestored.notices;
          mergedDeferredActive = deferred.remoteActive;
          break;
        }
        break;
      }
      if (restored) {
        restored.consumeRetainedSessions();
        acknowledgeRestoredProject(projectId, restored.tabs);
      }

      const preservedTabsByProject = { ...state.preservedTabsByProject };
      delete preservedTabsByProject[projectId];
      const nextTabsByProject = { ...state.tabsByProject };
      if (restored) nextTabsByProject[projectId] = restored.tabs;
      else if (mergedDeferredTabs) nextTabsByProject[projectId] = mergedDeferredTabs;
      const nextActiveByProject = { ...state.activeTabIdByProject };
      if (mergedDeferredActive !== undefined) nextActiveByProject[projectId] = mergedDeferredActive;
      if (state.activeProjectId) {
        nextTabsByProject[state.activeProjectId] = state.tabs;
        nextActiveByProject[state.activeProjectId] = state.activeTabId;
      } else if (state.tabs.length > 0) {
        nextTabsByProject[PROJECTLESS_WORKSPACE_KEY] = state.tabs;
        delete preservedTabsByProject[PROJECTLESS_WORKSPACE_KEY];
        nextActiveByProject[PROJECTLESS_WORKSPACE_KEY] = state.activeTabId;
      }

      const restoredTabs = nextTabsByProject[projectId];
      const restoredActive = restoredTabs?.find((tab) => tab.tabId === nextActiveByProject[projectId])?.tabId
        ?? restoredTabs?.[0]?.tabId ?? null;
      const allNotices = [...(restored?.notices ?? []), ...mergedDeferredNotices];

      set({
        activeProjectId: projectId,
        preservedTabsByProject,
        ...(allNotices.length && { statusMessage: allNotices.join(' ') }),
        tabs: restoredTabs ?? [],
        activeTabId: restoredActive,
        tabsByProject: nextTabsByProject,
        activeTabIdByProject: nextActiveByProject,
        queryRuns: [],
      });

      void get().loadQueryRuns();

      const defaultConn = project.connections[0] ?? null;
      if (defaultConn) {
        if (!get().databasesByConn[defaultConn.id]) {
          void get().loadDatabases(defaultConn.id);
        }
        if (!get().schemas[schemaCacheKey(defaultConn.id, defaultConn.database ?? null)]) {
          void get().refreshSchema(defaultConn.id, false, defaultConn.database ?? null);
        }
      }

      const active = restoredTabs?.find((tab) => tab.tabId === restoredActive);
      if (active?.connectionId && active.connectionId !== defaultConn?.id) {
        void get().loadDatabases(active.connectionId);
        void get().refreshSchema(active.connectionId, false, active.database);
      }
      if (restoredTabs === undefined) {
        if (project.files.length > 0) {
          await get().openFile(projectId, project.files[0].id);
        } else {
          get().openScratchTab({
            connectionId: defaultConn?.id ?? null,
            database: defaultConn?.database ?? null,
          });
        }
      }
    },

    renameProject: async (projectId, name) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const updated = await api.updateProject(projectId, trimmed);
      await get().reloadProjects();
      set({ statusMessage: `Renamed project to "${updated.name}"` });
    },

    removeProjectState: (projectId) => {
      set((s) => {
        const nextTabsByProject = { ...s.tabsByProject };
        const nextActiveByProject = { ...s.activeTabIdByProject };
        const nextPreserved = { ...s.preservedTabsByProject };
        delete nextTabsByProject[projectId];
        delete nextActiveByProject[projectId];
        delete nextPreserved[projectId];
        if (s.activeProjectId !== projectId) {
          return {
            tabsByProject: nextTabsByProject,
            activeTabIdByProject: nextActiveByProject,
            preservedTabsByProject: nextPreserved,
          };
        }
        // Atomically promote any cached/preserved projectless scratch tabs into active tabs so a flush
        // between removeProjectState() and selectProject() never overwrites scratch drafts with [].
        const restoredScratch =
          nextTabsByProject[PROJECTLESS_WORKSPACE_KEY] ??
          (nextPreserved[PROJECTLESS_WORKSPACE_KEY]?.length
            ? restoreScratchTabs(nextPreserved[PROJECTLESS_WORKSPACE_KEY], generateSessionId)
            : []);
        delete nextTabsByProject[PROJECTLESS_WORKSPACE_KEY];
        delete nextPreserved[PROJECTLESS_WORKSPACE_KEY];
        const savedActiveScratch = nextActiveByProject[PROJECTLESS_WORKSPACE_KEY] ?? null;
        const nextActiveScratch =
          restoredScratch.find((t) => t.tabId === savedActiveScratch)?.tabId ??
          restoredScratch[0]?.tabId ??
          null;
        return {
          activeProjectId: null,
          tabs: restoredScratch,
          activeTabId: nextActiveScratch,
          tabsByProject: nextTabsByProject,
          activeTabIdByProject: nextActiveByProject,
          preservedTabsByProject: nextPreserved,
        };
      });
    },

    openFile: async (projectId, fileId) => {
      const existingNow = get().tabs.find((t) => t.fileId === fileId);
      if (existingNow && get().activeProjectId === projectId) {
        set({ activeTabId: existingNow.tabId, statusMessage: `Switched to ${existingNow.title}` });
        return;
      }

      const res = await api.getSqlFile(projectId, fileId);
      const project = get().projects.find((p) => p.id === projectId);
      const connId = res.file.defaultConnectionId ?? project?.connections[0]?.id ?? null;
      const conn = project?.connections.find((c) => c.id === connId);
      const db = res.file.defaultDatabase ?? conn?.database ?? null;

      const tab: EditorTab = {
        tabId: `tab_${fileId}`,
        sessionId: generateSessionId(),
        sessionStatus: null,
        selectedStatementIndices: [],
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
        resultTarget: null,
        resultStale: false,
        activeResultSetIndex: 0,
        stagedByResult: {},
      };

      set((s) => {
        if (s.activeProjectId !== projectId) {
          const projTabs = s.tabsByProject[projectId] ?? [];
          if (projTabs.some((t) => t.fileId === fileId)) return s;
          const updated = [...projTabs, tab];
          return {
            tabsByProject: { ...s.tabsByProject, [projectId]: updated },
            activeTabIdByProject: { ...s.activeTabIdByProject, [projectId]: tab.tabId },
          };
        }

        const alreadyOpen = s.tabs.find((t) => t.fileId === fileId);
        if (alreadyOpen) {
          return {
            activeTabId: alreadyOpen.tabId,
            activeTabIdByProject: { ...s.activeTabIdByProject, [projectId]: alreadyOpen.tabId },
            statusMessage: `Switched to ${alreadyOpen.title}`,
          };
        }

        const nextTabs = [...s.tabs, tab];
        return {
          tabs: nextTabs,
          activeTabId: tab.tabId,
          tabsByProject: { ...s.tabsByProject, [projectId]: nextTabs },
          activeTabIdByProject: { ...s.activeTabIdByProject, [projectId]: tab.tabId },
          statusMessage: res.recoveredFromBackup ? `Recovered ${res.file.displayName} from backup.` : `Opened ${res.file.displayName}`,
        };
      });

      if (connId && !get().schemas[schemaCacheKey(connId, db)]) {
        void get().refreshSchema(connId, false, db);
      }
    },

    openTableRows: async (connection, database, schema, table) => {
      const state = get();
      const sql = buildPreviewTableSql(connection.kind, schema, table);
      const existing = state.tabs.find((tab) =>
        !tab.fileId && !tab.externalPath && tab.content === sql &&
        tab.connectionId === connection.id && tab.database === database
      );
      if (existing) {
        state.setActiveTab(existing.tabId);
        if (existing.isExecuting || (existing.resultTarget?.sql === sql &&
            existing.resultTarget.connectionId === connection.id && existing.resultTarget.database === database &&
            existing.queryResult && !existing.queryResult.error && !existing.resultStale)) return;
      } else {
        state.openScratchTab({ title: table, content: sql, connectionId: connection.id, database });
      }
      await get().runActiveQuery(sql, { connectionId: connection.id, database });
    },

    openScratchTab: (opts) => {
      const state = get();
      const requestedProjectId =
        opts?.projectId === PROJECTLESS_WORKSPACE_KEY ? null : opts?.projectId;
      const targetProjectId =
        requestedProjectId !== undefined ? requestedProjectId : state.activeProjectId;
      const targetTabs =
        targetProjectId && targetProjectId !== state.activeProjectId
          ? (state.tabsByProject[targetProjectId] ?? [])
          : state.tabs;
      const targetActiveTabId =
        targetProjectId && targetProjectId !== state.activeProjectId
          ? (state.activeTabIdByProject[targetProjectId] ?? null)
          : state.activeTabId;
      const activeTab = targetTabs.find((t) => t.tabId === targetActiveTabId);
      const project = state.projects.find((p) => p.id === targetProjectId);
      const connId =
        opts?.connectionId !== undefined
          ? opts.connectionId
          : (activeTab?.connectionId ?? project?.connections[0]?.id ?? null);
      const db =
        opts?.database !== undefined
          ? opts.database
          : (activeTab?.database ?? project?.connections.find((c) => c.id === connId)?.database ?? null);
      const title = opts?.title ?? `Console ${scratchCounter++}`;
      const content = opts?.content ?? `-- ${title}\nSELECT 1;\n`;

      const tab: EditorTab = {
        tabId: opts?.externalPath
          ? `ext_${opts.externalPath}`
          : `scratch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        sessionId: generateSessionId(),
        sessionStatus: null,
        selectedStatementIndices: [],
        fileId: null,
        externalPath: opts?.externalPath ?? null,
        externalHistoryKey: opts?.externalHistoryKey ?? null,
        refreshSchemaAfterRun: opts?.refreshSchemaAfterRun,
        title,
        content,
        savedContent: content,
        isDirty: false,
        connectionId: connId,
        database: db,
        isExecuting: false,
        activeQueryId: null,
        queryResult: null,
        resultTarget: null,
        resultStale: false,
        activeResultSetIndex: 0,
        stagedByResult: {},
      };

      set((s) => {
        const destProjectId = requestedProjectId !== undefined ? requestedProjectId : s.activeProjectId;
        const isCurrentProject = destProjectId === s.activeProjectId;

        if (!isCurrentProject) {
          const destKey = destProjectId ?? PROJECTLESS_WORKSPACE_KEY;
          const projTabs = s.tabsByProject[destKey] ?? [];
          if (opts?.externalPath) {
            const existing = projTabs.find((t) => t.externalPath === opts.externalPath);
            if (existing) {
              return {
                activeTabIdByProject: { ...s.activeTabIdByProject, [destKey]: existing.tabId },
                statusMessage: `Opened ${existing.title} in ${project?.name ?? 'original project'}`,
              };
            }
          }
          const updatedProjTabs = [...projTabs, tab];
          return {
            tabsByProject: { ...s.tabsByProject, [destKey]: updatedProjTabs },
            activeTabIdByProject: { ...s.activeTabIdByProject, [destKey]: tab.tabId },
            statusMessage: `Opened ${title} in ${project?.name ?? 'original project'}`,
          };
        }

        if (opts?.externalPath) {
          const existing = s.tabs.find((t) => t.externalPath === opts.externalPath);
          if (existing) {
            return {
              activeTabId: existing.tabId,
              activeTabIdByProject: s.activeProjectId
                ? { ...s.activeTabIdByProject, [s.activeProjectId]: existing.tabId }
                : s.activeTabIdByProject,
              statusMessage: `Switched to ${existing.title}`,
            };
          }
        }
        const nextTabs = [...s.tabs, tab];
        const nextTabsByProject = { ...s.tabsByProject };
        if (s.activeProjectId) nextTabsByProject[s.activeProjectId] = nextTabs;
        else delete nextTabsByProject[PROJECTLESS_WORKSPACE_KEY];
        return {
          tabs: nextTabs,
          activeTabId: tab.tabId,
          tabsByProject: nextTabsByProject,
          activeTabIdByProject: {
            ...s.activeTabIdByProject,
            [s.activeProjectId ?? PROJECTLESS_WORKSPACE_KEY]: tab.tabId,
          },
          statusMessage: `Opened ${title}`,
        };
      });
    },

    promptNewSqlFile: async () => {
      const { projects, activeProjectId } = get();
      if (!activeProjectId || !projects.some((p) => p.id === activeProjectId)) {
        set({ statusMessage: 'Create or select a project first.' });
        return;
      }
      const res = await promptDialog({
        title: 'New Named SQL File',
        fields: [
          { key: 'name', label: 'Friendly Display Name', defaultValue: 'New Query', required: true },
          { key: 'folder', label: 'Folder (optional)', placeholder: 'e.g. reporting, migrations' },
          { key: 'tags', label: 'Tags (optional, comma-separated)', placeholder: 'e.g. billing, prod' },
        ],
        confirmLabel: 'Create File',
      });
      if (!res?.name.trim()) return;
      const tags = (res.tags ?? '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      await get().createFile(res.name.trim(), res.folder?.trim() || null, tags);
    },

    openSqlFileFromDisk: async (explicitPath) => {
      const initialState = get();
      const originProject = initialState.projects.find((p) => p.id === initialState.activeProjectId);
      if (!originProject) {
        set({ statusMessage: 'No active project to open SQL file into.' });
        return;
      }

      // Freeze the origin project and its connection defaults across async picker/dialog awaits
      const originProjectId = originProject.id;
      const originActiveTab = initialState.tabs.find((t) => t.tabId === initialState.activeTabId);
      const originConnectionId = originActiveTab?.connectionId ?? originProject.connections[0]?.id ?? null;
      const originConn = originProject.connections.find((c) => c.id === originConnectionId);
      const originDatabase = originActiveTab?.database ?? originConn?.database ?? null;

      let filePath = explicitPath?.trim() || null;
      if (!filePath) {
        if (isTauriRuntime()) {
          filePath = await pickFile('Open SQL File', [
            { name: 'SQL Files', extensions: ['sql', 'ddl', 'dml'] },
          ]);
        } else {
          const prompted = await promptDialog({
            title: 'Open SQL File',
            message: 'Enter the full path to a .sql, .ddl, or .dml file on disk:',
            fields: [
              {
                key: 'path',
                label: 'SQL File Path',
                placeholder: 'C:\\path\\to\\query.sql or /Users/you/query.sql',
                required: true,
              },
            ],
            confirmLabel: 'Open',
          });
          filePath = prompted?.path?.trim() || null;
        }
      }

      if (!filePath) return;

      try {
        const inspected = await api.inspectExternalSqlFile(originProjectId, filePath);

        if (inspected.isInProject) {
          if (inspected.existingFileId) {
            await get().openFile(originProjectId, inspected.existingFileId);
            return;
          }
          const registered = await api.registerExistingProjectFile(originProjectId, inspected.absolutePath);
          await get().reloadProjects();
          await get().openFile(originProjectId, registered.file.id);
          set({ statusMessage: `Added "${registered.file.displayName}" from project folder` });
          return;
        }

        // File is outside current project -> prompt whether to import into project or open directly
        const decision = await choiceDialog<'import' | 'external'>({
          title: 'Import SQL File into Project?',
          message: `"${inspected.fileName}" is outside the current project ("${originProject.name}").\n\nWould you like to import a copy into "${originProject.name}" (with version history & tags), or open it directly from its current disk location?`,
          choices: [
            { value: 'external', label: 'Open Without Importing', variant: 'secondary' },
            { value: 'import', label: 'Import into Project', variant: 'primary' },
          ],
        });

        if (!decision) return;

        if (decision === 'import') {
          const baseDisplayName = inspected.fileName.replace(/\.[^.]+$/, '') || inspected.fileName;
          const created = await api.createSqlFile(originProjectId, {
            displayName: baseDisplayName,
            initialContent: inspected.content,
            defaultConnectionId: originConnectionId,
            defaultDatabase: originDatabase,
          });
          await get().reloadProjects();
          await get().openFile(originProjectId, created.file.id);
          set({ statusMessage: `Imported "${created.file.displayName}" into ${originProject.name}` });
        } else {
          get().openScratchTab({
            title: inspected.fileName,
            content: inspected.content,
            externalPath: inspected.absolutePath,
            externalHistoryKey: inspected.historyKey,
            projectId: originProjectId,
            connectionId: originConnectionId,
            database: originDatabase,
          });
          set({ statusMessage: `Opened external file ${inspected.absolutePath}` });
        }
      } catch (err) {
        set({ statusMessage: `Failed to open SQL file: ${err instanceof Error ? err.message : String(err)}` });
      }
    },

    togglePinTab: (tabId) => {
      const { tabs, activeProjectId, tabsByProject } = get();
      const target = tabs.find((tab) => tab.tabId === tabId);
      if (!target) return;
      const rest = tabs.filter((tab) => tab !== target);
      const next = [...rest.filter((tab) => tab.isPinned), { ...target, isPinned: !target.isPinned },
        ...rest.filter((tab) => !tab.isPinned)];
      set({
        tabs: next,
        ...(activeProjectId ? { tabsByProject: { ...tabsByProject, [activeProjectId]: next } } : {}),
      });
    },
    closeTab: (id) => closeMatching((tab) => tab.tabId === id, false),
    closeOtherTabs: (id) => closeMatching((tab) => tab.tabId !== id && get().tabs.some((t) => t.tabId === id)),
    closeTabsToRight: (id) => closeMatching((_, index) => {
      const target = get().tabs.findIndex((t) => t.tabId === id);
      return target >= 0 && index > target;
    }),
    closeSavedTabs: () => closeMatching((tab) =>
      !!(tab.fileId || tab.externalPath) && !tab.isDirty && !isTabBusy(tab) && !tab.sessionStatus?.inTransaction),
    closeAllTabs: () => closeMatching(() => true),

    setActiveTab: (tabId) =>
      set((s) => ({
        activeTabId: tabId,
        activeTabIdByProject: s.activeProjectId
          ? { ...s.activeTabIdByProject, [s.activeProjectId]: tabId }
          : s.activeTabIdByProject,
      })),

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
      set((s) => {
        const nextTabs = s.tabs.map((t) => (t.fileId === fileId ? { ...t, title: updated.displayName } : t));
        return {
          tabs: nextTabs,
          tabsByProject: { ...s.tabsByProject, [activeProjectId]: nextTabs },
          statusMessage: `Updated "${updated.displayName}"`,
        };
      });
    },

    deleteFile: async (fileId, deleteFromDisk = false) => {
      const { activeProjectId } = get();
      if (!activeProjectId) return;
      await api.deleteSqlFile(activeProjectId, fileId, deleteFromDisk);
      await get().reloadProjects();

      set((s) => {
        const nextProjTabs = (s.tabsByProject[activeProjectId] ?? []).filter((t) => t.fileId !== fileId);
        const nextTabsByProject = { ...s.tabsByProject, [activeProjectId]: nextProjTabs };

        if (s.activeProjectId !== activeProjectId) {
          return { tabsByProject: nextTabsByProject, statusMessage: 'Deleted SQL file' };
        }

        const nextTabs = s.tabs.filter((t) => t.fileId !== fileId);
        const nextActive = nextTabs.some((t) => t.tabId === s.activeTabId)
          ? s.activeTabId
          : (nextTabs[0]?.tabId ?? null);

        return {
          tabs: nextTabs,
          activeTabId: nextActive,
          tabsByProject: { ...nextTabsByProject, [activeProjectId]: nextTabs },
          activeTabIdByProject: { ...s.activeTabIdByProject, [activeProjectId]: nextActive },
          statusMessage: 'Deleted SQL file',
        };
      });
    },

    setActiveTabContent: (sql) => {
      const { activeTabId } = get();
      if (!activeTabId) return;
      updateTab(activeTabId, (t) => ({ ...t, content: sql, isDirty: sql !== t.savedContent }));
    },

    setActiveTabConnection: (connectionId, database) => {
      const id = get().activeTabId;
      if (id) get().setTabConnection(id, connectionId, database);
    },
    setTabConnection: (activeTabId, connectionId, database) => {
      const { tabs, projects, activeProjectId } = get();
      const currentTab = tabs.find((t) => t.tabId === activeTabId);
      const project = projects.find((p) => p.id === activeProjectId);
      const conn = project?.connections.find((c) => c.id === connectionId);
      const nextDb = database !== undefined ? database : (conn?.database ?? null);

      const changed = currentTab && (currentTab.connectionId !== connectionId || currentTab.database !== nextDb);
      if (changed && currentTab.sessionId && typeof api.closeSession === 'function') {
        void api.closeSession(currentTab.sessionId).catch(() => {});
      }

      updateTab(activeTabId, (t) => ({
        ...t,
        connectionId,
        database: nextDb,
        sessionId: changed ? generateSessionId() : t.sessionId,
        sessionStatus: changed ? null : t.sessionStatus,
      }));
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
      const id = get().activeTabId;
      if (id) get().setTabDatabase(id, database);
    },
    setTabDatabase: (activeTabId, database) => {
      const { tabs } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      if (!tab) return;
      const changed = tab.database !== database;
      if (changed && tab.sessionId && typeof api.closeSession === 'function') {
        void api.closeSession(tab.sessionId).catch(() => {});
      }
      updateTab(tab.tabId, (t) => ({
        ...t,
        database,
        sessionId: changed ? generateSessionId() : t.sessionId,
        sessionStatus: changed ? null : t.sessionStatus,
      }));
      if (tab.connectionId && !get().schemas[schemaCacheKey(tab.connectionId, database)]) {
        void get().refreshSchema(tab.connectionId, false, database);
      }
    },

    formatActiveSql: () => {
      const id = get().activeTabId;
      if (id) get().formatTabSql(id);
    },
    formatTabSql: (activeTabId) => {
      const { tabs, projects, activeProjectId } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      if (!tab || !tab.content.trim()) return;
      const project = projects.find((p) => p.id === activeProjectId);
      const conn = project?.connections.find((c) => c.id === tab.connectionId);
      const result = formatSqlQueryWithResult(tab.content, conn?.kind ?? null);
      if (result.unsupportedReason) {
        set({ statusMessage: result.unsupportedReason });
        return;
      }
      if (!result.changed) {
        set({ statusMessage: 'SQL is already formatted' });
        return;
      }
      updateTab(tab.tabId, (t) => ({
        ...t,
        content: result.formatted,
        isDirty: result.formatted !== t.savedContent,
      }));
      set({ statusMessage: `Formatted SQL${conn ? ` (${conn.kind})` : ''}` });
    },

    saveActiveTab: async (trigger, label) => {
      const id = get().activeTabId;
      if (id) await get().saveTab(id, trigger, label);
    },
    saveTab: async (activeTabId, trigger = 'save', label) => {
      const { activeProjectId, tabs } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      if (!activeProjectId || !tab) return;

      if (!tab.fileId && tab.externalPath) {
        const contentToSave = tab.content;
        const saved = await api.saveExternalSqlFile(tab.externalPath, contentToSave, activeProjectId);
        updateProjectTab(activeProjectId, tab.tabId, (t) => ({
          ...t,
          externalHistoryKey: saved?.historyKey ?? t.externalHistoryKey,
          savedContent: contentToSave,
          isDirty: t.content !== contentToSave,
        }));
        set({ statusMessage: `Saved external file "${tab.title}"` });
        return;
      }

      if (!tab.fileId) {
        const result = await promptDialog({
          title: 'Save Scratch Console to Project',
          fields: [
            { key: 'name', label: 'Friendly Display Name', defaultValue: tab.title, required: true },
            { key: 'folder', label: 'Folder (optional)', placeholder: 'e.g. reporting, migrations' },
            { key: 'tags', label: 'Tags (optional, comma-separated)', placeholder: 'e.g. billing, prod' },
          ],
          confirmLabel: 'Save File',
        });
        if (!result) return;

        const name = result.name.trim();
        if (!name) return;
        const tags = (result.tags ?? '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);

        await flushDrafts();
        const created = await api.createSqlFile(activeProjectId, {
          sourceHistoryFileId: tab.tabId,
          displayName: name,
          defaultConnectionId: tab.connectionId,
          defaultDatabase: tab.database,
          initialContent: tab.content,
          folder: result.folder?.trim() || null,
          tags,
        });
        await get().reloadProjects();
        updateProjectTab(activeProjectId, tab.tabId, (t) => ({
          ...t,
          fileId: created.file.id,
          title: created.file.displayName,
          relativePath: created.file.relativePath,
          savedContent: created.content,
          isDirty: t.content !== created.content,
        }));
        set({ statusMessage: `Saved console as "${created.file.displayName}"` });
        return;
      }

      const contentToSave = tab.content;
      const res = await api.saveSqlFile(activeProjectId, tab.fileId, contentToSave, {
        defaultConnectionId: tab.connectionId,
        defaultDatabase: tab.database,
        trigger,
        label,
      });
      await get().reloadProjects();
      updateProjectTab(activeProjectId, tab.tabId, (t) => ({
        ...t,
        title: res.file.displayName,
        savedContent: res.content,
        isDirty: t.content !== res.content,
      }));
      set({ statusMessage: `Saved "${res.file.displayName}" (snapshot recorded)` });
    },

    loadDatabases: async (connectionId) => {
      const { activeProjectId } = get();
      if (!activeProjectId) return [];
      try {
        const res = await retryWithAzureFirewall(() => api.listDatabases(activeProjectId, connectionId));
        set((s) => ({
          databasesByConn: { ...s.databasesByConn, [connectionId]: res.databases },
        }));
        return res.databases;
      } catch (error) {
        set({ statusMessage: `Could not load databases: ${error instanceof Error ? error.message : String(error)}` });
        return [];
      }
    },

    refreshSchema: async (connectionId, force = true, database = null) => {
      const { activeProjectId } = get();
      if (!activeProjectId) return;
      try {
        const schema = await retryWithAzureFirewall(() => api.getSchema(activeProjectId, connectionId, force, database));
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

    updateConnectionVisibleDatabases: async (connectionId, visibleDatabases) => {
      const { activeProjectId, projects } = get();
      if (!activeProjectId) return;
      const project = projects.find((p) => p.id === activeProjectId);
      const conn = project?.connections.find((c) => c.id === connectionId);
      if (!conn) return;
      const updatedConfig: ConnectionConfig = {
        ...conn,
        visibleDatabases,
      };
      await api.upsertConnection(activeProjectId, updatedConfig);
      await get().reloadProjects();
      set({
        statusMessage:
          visibleDatabases === null
            ? `Showing all databases for "${conn.name}"`
            : `Showing ${visibleDatabases.length} database(s) for "${conn.name}"`,
      });
    },

    duplicateConnection: async (connectionId) => {
      const { activeProjectId, projects } = get();
      if (!activeProjectId) return null;
      const source = projects.find((p) => p.id === activeProjectId)?.connections.find((c) => c.id === connectionId);
      const created = await api.duplicateConnection(activeProjectId, connectionId);
      await get().reloadProjects();
      set({
        statusMessage: source
          ? `Duplicated "${source.name}" as "${created.name}"`
          : `Duplicated connection as "${created.name}"`,
      });
      return created;
    },

    deleteConnection: async (connectionId) => {
      const { activeProjectId, tabs } = get();
      if (!activeProjectId) return;
      for (const tab of tabs) {
        if (tab.connectionId === connectionId && tab.sessionId && typeof api.closeSession === 'function') {
          void api.closeSession(tab.sessionId).catch(() => {});
        }
      }
      await api.deleteConnection(activeProjectId, connectionId);
      await get().reloadProjects();
      set((s) => {
        const nextTabs = s.tabs.map((t) =>
          t.connectionId === connectionId
            ? { ...t, connectionId: null, database: null, sessionId: generateSessionId(), sessionStatus: null }
            : t
        );
        return {
          tabs: nextTabs,
          tabsByProject: { ...s.tabsByProject, [activeProjectId]: nextTabs },
          statusMessage: 'Connection deleted',
        };
      });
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

      if (isTabBusy(tab)) return;

      const connectionId = targetOverride?.connectionId ?? tab.connectionId;
      const database = targetOverride !== undefined ? (targetOverride.database ?? null) : tab.database;
      if (!connectionId) {
        set({ statusMessage: 'Select a connection first.' });
        return;
      }

      const sql = (sqlOverride ?? tab.content).trim();
      if (!sql) return;

      await executeForTab(activeProjectId, tab.tabId, tab.fileId, connectionId, database, sql, {
        page: 1,
        pageSize: get().gridPageSize,
        sortColumn: null,
        sortDirection: null,
        filters: targetOverride?.filters,
      });
    },

    rerunTabQuery: async (projectId, tabId, target) => {
      const state = get();
      const tabList = state.activeProjectId === projectId ? state.tabs : (state.tabsByProject[projectId] ?? []);
      const tab = tabList.find((t) => t.tabId === tabId);
      if (!tab || tab.isExecuting || tab.isResettingSession) return;
      await executeForTab(projectId, tabId, tab.fileId, target.connectionId, target.database, target.sql, {
        page: target.page ?? 1,
        pageSize: target.pageSize ?? state.gridPageSize,
        sortColumn: target.sortColumn ?? null,
        sortDirection: target.sortDirection ?? null,
        sessionId: target.sessionId,
        filters: target.filters,
      });
    },

    goToResultPage: async (page) => {
      const { tabs, activeTabId, gridPageSize } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      const target = tab?.resultTarget;
      if (!tab || !target || !target.canPageAndSort || isTabBusy(tab)) return;
      const nextPage = Math.max(1, Math.floor(page));
      await executeForTab(target.projectId, tab.tabId, tab.fileId, target.connectionId, target.database, target.sql, {
        page: nextPage,
        pageSize: target.pageSize ?? gridPageSize,
        sortColumn: target.sortColumn ?? null,
        sortDirection: target.sortDirection ?? null,
        sessionId: target.sessionId,
        filters: target.filters,
        recordHistory: false,
      });
    },

    setGridPageSize: async (pageSize) => {
      const clamped = Math.max(10, Math.min(10000, Math.floor(pageSize)));
      writeStoredPref('dbexplorer.gridPageSize', clamped);
      set({ gridPageSize: clamped });
      const { tabs, activeTabId } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      const target = tab?.resultTarget;
      if (!tab || !target || !target.canPageAndSort || isTabBusy(tab)) return;
      await executeForTab(target.projectId, tab.tabId, tab.fileId, target.connectionId, target.database, target.sql, {
        page: 1,
        pageSize: clamped,
        sortColumn: target.sortColumn ?? null,
        sortDirection: target.sortDirection ?? null,
        sessionId: target.sessionId,
        filters: target.filters,
        recordHistory: false,
      });
    },

    filterActiveResult: async (filters) => {
      const { tabs, activeTabId, gridPageSize } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      const target = tab?.resultTarget;
      if (!tab || !target || !tab.queryResult?.canFilter || isTabBusy(tab)) return;
      await executeForTab(target.projectId, tab.tabId, tab.fileId, target.connectionId, target.database, target.sql, {
        page: 1,
        pageSize: target.pageSize ?? gridPageSize,
        sortColumn: target.sortColumn,
        sortDirection: target.sortDirection,
        sessionId: target.sessionId,
        filters,
        preserveResultOnError: true,
        recordHistory: false,
      });
    },

    sortActiveResult: async (columnName, direction) => {
      const { tabs, activeTabId, gridPageSize } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      const target = tab?.resultTarget;
      if (!tab || !target || !target.canPageAndSort || isTabBusy(tab)) return;
      await executeForTab(target.projectId, tab.tabId, tab.fileId, target.connectionId, target.database, target.sql, {
        page: 1,
        pageSize: target.pageSize ?? gridPageSize,
        sortColumn: columnName,
        sortDirection: columnName ? (direction ?? 'asc') : null,
        sessionId: target.sessionId,
        filters: target.filters,
        recordHistory: false,
      });
    },

    cancelActiveQuery: async (tabId = get().activeTabId ?? undefined) => {
      const tab = get().tabs.find((t) => t.tabId === tabId);
      if (!tab?.activeQueryId || !tab.isExecuting) return;
      set({ statusMessage: 'Cancelling query…' });
      await api.cancelQuery(tab.activeQueryId);
    },

    executeTabTransactionAction: async (action, autoCommit, activeTabId = get().activeTabId ?? undefined) => {
      const { activeProjectId, tabs } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      if (!activeProjectId || !tab || !tab.connectionId || isTabBusy(tab)) return;

      const sessionId = tab.sessionId ?? tab.tabId;
      const connectionId = tab.connectionId;
      updateProjectTab(activeProjectId, tab.tabId, (t) => ({
        ...t,
        sessionId: t.sessionId ?? sessionId,
        isExecuting: true,
      }));

      try {
        const res = await retryWithAzureFirewall(() => api.sessionTransaction(sessionId, {
          projectId: activeProjectId,
          connectionId,
          database: tab.database,
          action,
          autoCommit,
        }));
        updateProjectTab(activeProjectId, tab.tabId, (t) => {
          const sessionStillMatches = (t.sessionId ?? t.tabId) === sessionId;
          return {
            ...t,
            isExecuting: false,
            database: sessionStillMatches && isMultiDatabaseKind(res.session.kind)
              ? (res.session.database ?? t.database)
              : t.database,
            sessionStatus: sessionStillMatches ? res.session : t.sessionStatus,
          };
        });
        if (res.error) {
          set({ statusMessage: `Transaction ${action} failed: ${res.error}` });
        } else {
          const msg =
            action === 'begin'
              ? 'Transaction started (uncommitted)'
              : action === 'commit'
                ? 'Transaction committed'
                : action === 'rollback'
                  ? 'Transaction rolled back'
                  : `Auto-commit ${res.session.autoCommit ? 'ON' : 'OFF'}`;
          set({ statusMessage: msg });
        }
      } catch (err) {
        updateProjectTab(activeProjectId, tab.tabId, (t) => ({ ...t, isExecuting: false }));
        set({
          statusMessage: `Transaction ${action} failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },

    updateTabSessionStatus: (projectId, tabId, session) => {
      updateProjectTab(projectId, tabId, (t) =>
        (t.sessionId ?? t.tabId) === session.sessionId
          ? {
              ...t,
              sessionStatus: session,
              database: isMultiDatabaseKind(session.kind) ? (session.database ?? t.database) : t.database,
            }
          : t
      );
    },

    beginTabSessionOp: (projectId, tabId) => {
      updateProjectTab(projectId, tabId, (t) => ({
        ...t,
        pendingSessionOps: (t.pendingSessionOps ?? 0) + 1,
      }));
    },

    endTabSessionOp: (projectId, tabId) => {
      updateProjectTab(projectId, tabId, (t) => ({
        ...t,
        pendingSessionOps: Math.max(0, (t.pendingSessionOps ?? 1) - 1),
      }));
    },

    resetActiveTabSession: () => get().resetTabSession(),
    resetTabSession: async (activeTabId = get().activeTabId ?? undefined) => {
      const { activeProjectId, tabs } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      if (!activeProjectId || !tab || isTabBusy(tab)) return;

      if (tab.sessionStatus?.inTransaction) {
        const ok = await confirmDialog({
          title: 'Reset Session with Uncommitted Transaction?',
          message: 'Resetting this session will roll back the active transaction and drop any temporary tables or session variables.',
          confirmLabel: 'Rollback & Reset',
          destructive: true,
        });
        if (!ok) return;
      }

      clearRetainedSession(activeProjectId, tab.tabId);
      updateProjectTab(activeProjectId, tab.tabId, (t) => ({
        ...t,
        isResettingSession: true,
        pendingSessionOps: (t.pendingSessionOps ?? 0) + 1,
      }));
      const oldSessionId = tab.sessionId ?? tab.tabId;
      try {
        if (typeof api.closeSession === 'function') {
          try {
            await api.closeSession(oldSessionId);
          } catch {
            // Best-effort close
          }
        }
      } finally {
        clearRetainedSession(activeProjectId, tab.tabId);
        updateProjectTab(activeProjectId, tab.tabId, (t) => ({
          ...t,
          sessionId: generateSessionId(),
          sessionStatus: null,
          isResettingSession: false,
          pendingSessionOps: Math.max(0, (t.pendingSessionOps ?? 1) - 1),
        }));
      }
      set({ statusMessage: 'Database session reset (temporary tables & session state cleared)' });
    },

    toggleTabStatementSelection: (tabId, statementIndex, rangeAnchorIndex = null) => {
      updateTab(tabId, (t) => {
        const current = new Set(t.selectedStatementIndices ?? []);
        if (rangeAnchorIndex !== null && rangeAnchorIndex !== undefined && rangeAnchorIndex >= 0) {
          const lo = Math.min(rangeAnchorIndex, statementIndex);
          const hi = Math.max(rangeAnchorIndex, statementIndex);
          const shouldSelect = !current.has(statementIndex);
          for (let idx = lo; idx <= hi; idx++) {
            if (shouldSelect) current.add(idx);
            else current.delete(idx);
          }
        } else if (current.has(statementIndex)) {
          current.delete(statementIndex);
        } else {
          current.add(statementIndex);
        }
        return {
          ...t,
          selectedStatementIndices: Array.from(current).sort((a, b) => a - b),
        };
      });
    },

    setTabSelectedStatements: (tabId, indices) => {
      const normalized = Array.from(new Set(indices.filter((i) => i >= 0))).sort((a, b) => a - b);
      updateTab(tabId, (t) => ({ ...t, selectedStatementIndices: normalized }));
    },

    clearTabSelectedStatements: (tabId) => {
      updateTab(tabId, (t) =>
        (t.selectedStatementIndices?.length ?? 0) === 0 ? t : { ...t, selectedStatementIndices: [] }
      );
    },

    loadQueryRuns: async () => {
      const { activeProjectId } = get();
      if (!activeProjectId) return;
      const generation = ++queryRunsRequestGeneration;
      try {
        const queryRuns = await api.listQueryRuns(activeProjectId, QUERY_HISTORY_LIMIT);
        if (generation === queryRunsRequestGeneration && get().activeProjectId === activeProjectId) {
          set({ queryRuns });
        }
      } catch {
        // Best effort
      }
    },

    setActiveHistoryScope: (historyScope) => {
      const { activeTabId } = get();
      if (activeTabId) updateTab(activeTabId, (tab) => ({ ...tab, historyScope }));
    },

    // Preserve staged changes per result set; selecting the active set is a no-op
    setActiveResultSetIndex: (index) => {
      const { activeTabId } = get();
      if (!activeTabId) return;
      updateTab(activeTabId, (t) => (t.activeResultSetIndex === index ? t : { ...t, activeResultSetIndex: index }));
    },

    setActiveBottomTab: (bottomTab) => {
      const { activeTabId } = get();
      if (!activeTabId) return;
      updateTab(activeTabId, (t) => (t.bottomTab === bottomTab ? t : { ...t, bottomTab }));
    },

    clearActiveExplainPlan: () => {
      const { activeTabId } = get();
      if (!activeTabId) return;
      explainAbortByTab.get(activeTabId)?.abort();
      explainAbortByTab.delete(activeTabId);
      updateTab(activeTabId, (t) => ({
        ...t,
        explainPlan: null,
        bottomTab: t.bottomTab === 'plan' ? 'results' : t.bottomTab,
      }));
    },

    explainActiveStatement: async (sql) => {
      const { activeProjectId, tabs, activeTabId } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      if (!activeProjectId || !tab || !tab.connectionId) return;
      const connectionId = tab.connectionId;
      const database = tab.database;
      const tabId = tab.tabId;
      const requestNonce = ++explainNonce;

      explainAbortByTab.get(tabId)?.abort();
      const abort = new AbortController();
      explainAbortByTab.set(tabId, abort);

      set({ showBottomPanel: true, statusMessage: 'Getting estimated query plan…' });
      updateProjectTab(activeProjectId, tabId, (t) => ({
        ...t,
        bottomTab: 'plan',
        explainPlan: {
          sql,
          connectionId,
          database,
          loading: true,
          plan: null,
          error: null,
          requestNonce,
        },
      }));

      try {
        const plan = await retryWithAzureFirewall(() =>
          api.explainQuery(activeProjectId, connectionId, database, sql, abort.signal)
        );
        if (abort.signal.aborted) return;
        updateProjectTab(activeProjectId, tabId, (t) =>
          t.explainPlan?.requestNonce === requestNonce
            ? { ...t, explainPlan: { ...t.explainPlan, loading: false, plan, error: null } }
            : t
        );
        set({ statusMessage: 'Estimated query plan ready.' });
      } catch (failure) {
        if (abort.signal.aborted) return;
        const message = failure instanceof Error ? failure.message : String(failure);
        updateProjectTab(activeProjectId, tabId, (t) =>
          t.explainPlan?.requestNonce === requestNonce
            ? { ...t, explainPlan: { ...t.explainPlan, loading: false, plan: null, error: message } }
            : t
        );
        set({ statusMessage: `Explain failed: ${message}` });
      } finally {
        if (explainAbortByTab.get(tabId) === abort) {
          explainAbortByTab.delete(tabId);
        }
      }
    },

    stageCellEdit: (rowIndex, columnName, originalValue, newValue) => {
      const key = `${rowIndex}::${columnName}`;
      mutateActiveStaged((cur) => {
        const nextEdits = { ...cur.edits };
        const same =
          (originalValue === null || originalValue === undefined) && (newValue === null || newValue === undefined)
            ? true
            : originalValue === newValue || (typeof originalValue === 'string' && originalValue === newValue);
        if (same) {
          delete nextEdits[key];
        } else {
          nextEdits[key] = { rowIndex, columnName, originalValue, newValue };
        }
        return { ...cur, edits: nextEdits };
      });
    },

    addPendingInsertRow: () => {
      const insertId = `ins_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      mutateActiveStaged((cur) => ({
        ...cur,
        inserts: [{ insertId, values: {} }, ...cur.inserts],
      }));
    },

    updatePendingInsertCell: (insertId, columnName, value) => {
      mutateActiveStaged((cur) => ({
        ...cur,
        inserts: cur.inserts.map((ins) =>
          ins.insertId === insertId ? { ...ins, values: { ...ins.values, [columnName]: value } } : ins
        ),
      }));
    },

    unsetPendingInsertCell: (insertId, columnName) => {
      mutateActiveStaged((cur) => ({
        ...cur,
        inserts: cur.inserts.map((ins) => {
          if (ins.insertId !== insertId) return ins;
          const nextVals = { ...ins.values };
          delete nextVals[columnName];
          return { ...ins, values: nextVals };
        }),
      }));
    },

    removePendingInsertRow: (insertId) => {
      mutateActiveStaged((cur) => ({
        ...cur,
        inserts: cur.inserts.filter((ins) => ins.insertId !== insertId),
      }));
    },

    togglePendingDeleteRow: (rowIndex) => {
      mutateActiveStaged((cur) => {
        const exists = cur.deletes.includes(rowIndex);
        return {
          ...cur,
          deletes: exists ? cur.deletes.filter((r) => r !== rowIndex) : [...cur.deletes, rowIndex],
        };
      });
    },

    clearPendingEdits: () => {
      mutateActiveStaged(() => EMPTY_STAGED_CHANGES);
    },

    clearPendingEditsForResult: (projectId, tabId, queryId, resultSetIndex) => {
      const key = stagedResultKey(queryId, resultSetIndex);
      updateProjectTab(projectId, tabId, (t) => {
        if (!t.stagedByResult[key]) return t;
        const nextStaged = { ...t.stagedByResult };
        delete nextStaged[key];
        return { ...t, stagedByResult: nextStaged };
      });
    },

    markDatabaseResultsStale: (projectId, connection, database) => {
      const state = get();
      const tabs = state.activeProjectId === projectId ? state.tabs : state.tabsByProject[projectId] ?? [];
      for (const tab of tabs) {
        const result = tab.resultTarget;
        if (result?.connectionId === connection.id && (!isMultiDatabaseKind(connection.kind) || result.database === database))
          state.markResultStale(projectId, tab.tabId, result.queryId);
      }
    },

    markResultStale: (projectId, tabId, queryId) => {
      updateProjectTab(projectId, tabId, (t) =>
        t.resultTarget?.queryId === queryId ? { ...t, resultStale: true } : t
      );
    },

    openHistoryModal: (target) => {
      const { activeProjectId, projects } = get();
      const file = projects.find((p) => p.id === activeProjectId)?.files.find((f) => f.id === target);
      const historyTarget = typeof target === 'string'
        ? activeProjectId && { projectId: activeProjectId, fileId: target, title: file?.displayName ?? target, isTrackedFile: true }
        : target;
      set({ historyTarget: historyTarget || null, historyFileId: historyTarget ? historyTarget.fileId : null });
    },
    revealFileInExplorer: (fileId) => set({ showLeftSidebar: true, revealedFileRequest: { fileId, nonce: Date.now() } }),
    openConnectionModal: (editing = null) => {
      const { projects, activeProjectId } = get();
      if (!activeProjectId || !projects.some((p) => p.id === activeProjectId)) {
        set({
          showConnectionModal: false,
          editingConnection: null,
          statusMessage: 'Create or select a project before adding a connection.',
        });
        return;
      }
      set({ showConnectionModal: true, editingConnection: editing });
    },
    closeConnectionModal: () => set({ showConnectionModal: false, editingConnection: null }),
    setShowProjectModal: (open) => set({ showProjectModal: open }),
    setShowSshModal: (open, profileId = null) => {
      if (open) {
        const { projects, activeProjectId } = get();
        if (!activeProjectId || !projects.some((p) => p.id === activeProjectId)) {
          set({
            showSshModal: false,
            editingSshProfileId: null,
            statusMessage: 'Create or select a project before managing SSH profiles.',
          });
          return;
        }
        set({ showSshModal: true, editingSshProfileId: profileId });
        return;
      }
      set({ showSshModal: false, editingSshProfileId: null });
    },
    setShowCommandPalette: (open) => set({ showCommandPalette: open }),
    setShowLeftSidebar: (open) => set({ showLeftSidebar: open }),
    setShowBottomPanel: (open) => set({ showBottomPanel: open }),
    setShowAiPanel: (open) => set({ showAiPanel: open }),
    setSidebarWidth: (sidebarWidth) => set({ sidebarWidth }),
    setAiWidth: (aiWidth) => set({ aiWidth }),
    setEditorHeight: (editorHeight) => set({ editorHeight }),
    setShowEditorToolbar: (showEditorToolbar) => {
      writeStoredPref('dbexplorer.showEditorToolbar', showEditorToolbar);
      set({ showEditorToolbar });
    },
    resetLayout: () => {
      writeStoredPref('dbexplorer.showEditorToolbar', true);
      set(defaultLayout);
    },
    openSettingsModal: (tab = 'general') =>
      set({ showSettingsModal: true, settingsTab: tab, showAiSettingsModal: tab === 'ai' }),
    closeSettingsModal: () => set({ showSettingsModal: false, showAiSettingsModal: false }),
    setShowAiSettingsModal: (open) =>
      set({ showSettingsModal: open, settingsTab: 'ai', showAiSettingsModal: open }),
    openHelpModal: (helpDialog) => set({ helpDialog }),
    closeHelpModal: () => set({ helpDialog: null }),
    setSqlFilesViewMode: (mode) => {
      writeStoredPref('dbexplorer.sqlFilesViewMode', mode);
      set({ sqlFilesViewMode: mode });
    },
    setEditorSettings: (patch) => {
      if (patch.editorFontSize !== undefined) writeStoredPref('dbexplorer.editorFontSize', patch.editorFontSize);
      if (patch.editorWordWrap !== undefined) writeStoredPref('dbexplorer.editorWordWrap', patch.editorWordWrap);
      if (patch.editorMinimap !== undefined) writeStoredPref('dbexplorer.editorMinimap', patch.editorMinimap);
      if (patch.tablesCollapsedByDefault !== undefined) {
        writeStoredPref('dbexplorer.tablesCollapsedByDefault', patch.tablesCollapsedByDefault);
      }
      set(patch);
    },
    setKeybinding: (actionId, binding) => {
      const { next } = assignKeybinding(get().keybindings, actionId, binding);
      saveStoredKeybindings(next);
      set({ keybindings: next });
    },
    resetKeybinding: (actionId) => {
      const { next } = assignKeybinding(get().keybindings, actionId, DEFAULT_KEYBINDINGS[actionId]);
      saveStoredKeybindings(next);
      set({ keybindings: next });
    },
    resetAllKeybindings: () => {
      const next: KeybindingsMap = { ...DEFAULT_KEYBINDINGS };
      saveStoredKeybindings(next);
      set({ keybindings: next });
    },

    openAiDiffModal: (proposedSql) => {
      const { activeProjectId, tabs, activeTabId } = get();
      const tab = tabs.find((t) => t.tabId === activeTabId);
      if (!activeProjectId || !tab) {
        get().openScratchTab({ title: 'AI Query', content: proposedSql });
        return;
      }
      set({
        pendingAiDiff: {
          projectId: activeProjectId,
          tabId: tab.tabId,
          fileId: tab.fileId,
          title: tab.title,
          originalSql: tab.content,
          proposedSql,
        },
      });
    },

    closeAiDiffModal: () => set({ pendingAiDiff: null }),

    applyAiSqlToTab: async (projectId, tabId, proposedSql) => {
      const findTab = (s: WorkspaceState) => {
        const tabList = s.activeProjectId === projectId ? s.tabs : (s.tabsByProject[projectId] ?? []);
        return tabList.find((t) => t.tabId === tabId);
      };

      const initialTab = findTab(get());
      if (!initialTab) return false;

      const expectedContent = initialTab.content;

      // Record a pre_ai_edit checkpoint BEFORE overwriting; abort if checkpoint fails so unsaved SQL is never lost
      if (initialTab.fileId) {
        try {
          await api.createCheckpoint(projectId, initialTab.fileId, expectedContent, 'Before AI edit');
        } catch (err) {
          set({
            statusMessage: `Pre-AI checkpoint failed — editor was not modified: ${err instanceof Error ? err.message : String(err)}`,
          });
          return false;
        }
      }

      // Only apply if the buffer still matches the exact checkpointed revision (prevent overwriting concurrent edits)
      let applied = false;
      let tabTitle = initialTab.title;
      set((s) => {
        const currentTab = findTab(s);
        if (!currentTab || currentTab.content !== expectedContent) {
          return s;
        }

        applied = true;
        tabTitle = currentTab.title;
        const applyUpdate = (t: EditorTab): EditorTab =>
          t.tabId === tabId
            ? { ...t, content: proposedSql, isDirty: proposedSql !== t.savedContent }
            : t;

        if (s.activeProjectId === projectId) {
          const nextTabs = s.tabs.map(applyUpdate);
          return {
            tabs: nextTabs,
            tabsByProject: { ...s.tabsByProject, [projectId]: nextTabs },
            pendingAiDiff: null,
          };
        }

        const stored = s.tabsByProject[projectId];
        if (!stored) return s;
        return {
          tabsByProject: { ...s.tabsByProject, [projectId]: stored.map(applyUpdate) },
          pendingAiDiff: null,
        };
      });

      if (!applied) {
        set({
          statusMessage: 'Editor changed while saving pre-AI checkpoint — AI edit was not applied to avoid overwriting your typing.',
        });
        return false;
      }

      set({
        statusMessage: initialTab.fileId
          ? `Applied AI SQL to "${tabTitle}" (pre-AI checkpoint saved)`
          : `Applied AI SQL to "${tabTitle}"`,
      });
      return true;
    },

    requestAiFixForError: (snapshot) => {
      const { aiExposureMode } = get();
      const nextMode = aiExposureMode === 'SchemaOnly' ? 'SchemaAndDiagnostics' : aiExposureMode;
      set({
        showAiPanel: true,
        aiExposureMode: nextMode,
        pendingAiFixPrompt: {
          ...snapshot,
          prompt: `My query failed with this error:\n\n${snapshot.errorMessage}\n\nPlease explain why it failed and provide a corrected SQL query.`,
          nonce: Date.now(),
        },
        statusMessage:
          aiExposureMode === 'SchemaOnly'
            ? 'Switched AI exposure to Schema + Diagnostics to diagnose SQL error'
            : 'Sending failed query & error snapshot to AI assistant…',
      });
    },

    consumePendingAiFixPrompt: () => set({ pendingAiFixPrompt: null }),
    setAiEndpointScopeKey: (scopeKey) => set({ aiEndpointScopeKey: scopeKey }),

    createManualCheckpoint: async (target) => {
      const { activeProjectId, tabs, activeTabId } = get();
      const projectKey = activeProjectId ?? PROJECTLESS_WORKSPACE_KEY;
      const fileId = typeof target === 'string' ? target : target?.fileId;
      const tabId = typeof target === 'object' ? target?.tabId : undefined;
      const tab = fileId ? tabs.find((t) => getTabHistoryFileId(t) === fileId)
        : tabs.find((t) => t.tabId === (tabId ?? activeTabId));
      const targetFileId = fileId ?? (tab && getTabHistoryFileId(tab));
      if (!targetFileId) return;

      const res = await promptDialog({
        title: 'Save Named History Checkpoint',
        message: 'Named checkpoints are always preserved when pruning old auto-snapshots.',
        fields: [
          {
            key: 'label',
            label: 'Checkpoint Label',
            placeholder: 'e.g. Before adding customer join',
            required: true,
          },
        ],
        confirmLabel: 'Save Checkpoint',
      });
      if (!res?.label.trim()) return;

      let content = tab?.content;
      if (content === undefined) {
        if (!activeProjectId) return;
        const fileRes = await api.getSqlFile(activeProjectId, targetFileId);
        content = fileRes.content;
      }

      await api.createCheckpoint(projectKey, targetFileId, content, res.label.trim());
      set({ statusMessage: `Saved checkpoint "${res.label.trim()}"` });
    },

    setAiExposureMode: (mode) => set({ aiExposureMode: mode }),
    setStatusMessage: (msg) => set({ statusMessage: msg }),
  };
});

export const {
  acknowledgeRestoredProject,
  peekDeferredRemote,
  clearDeferredRemote,
  flushWorkspaceState,
  flushAllBackups,
  flushDrafts,
} = installWorkspacePersistence(useWorkspaceStore);
