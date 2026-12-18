import type { StoreApi } from 'zustand';
import { api } from '../api/client';
import type { PersistedEditorTab, ProjectManifest, SessionStatus, WorkspaceStateSnapshot } from '../api/types';
import { isMultiDatabaseKind } from '../utils/databaseVisibility';
import type { EditorTab, WorkspaceState } from './useWorkspaceStore';

export const PROJECTLESS_WORKSPACE_KEY = '__scratch__';

// Preserves live DB sessions (e.g. open transactions) when an unchanged inactive project is refreshed from a 409 conflict.
const retainedSessions = new Map<string, { sessionId: string; sessionStatus: SessionStatus; tab: PersistedEditorTab }>();

function sessionRetentionKey(projectId: string, tabId: string): string {
  return `${projectId}::${tabId}`;
}

function isSessionCompatibleWithTab(sessionStatus: SessionStatus, tab: PersistedEditorTab): boolean {
  const sameDatabase =
    !isMultiDatabaseKind(sessionStatus.kind) ||
    (sessionStatus.database ?? null) === (tab.database ?? null);
  return sessionStatus.connectionId === tab.connectionId && sameDatabase;
}

function reconcileActiveTransactionTab(
  reconciledRemote: PersistedEditorTab[],
  sessionStatus: SessionStatus | null,
  txTab: PersistedEditorTab,
  forcePreserve = false
): void {
  const preserve = forcePreserve || Boolean(sessionStatus?.inTransaction);
  if (!preserve) return;
  const existingIdx = reconciledRemote.findIndex((t) => t.tabId === txTab.tabId);
  if (existingIdx < 0) {
    reconciledRemote.push(txTab);
    return;
  }
  const incompatible = sessionStatus
    ? !isSessionCompatibleWithTab(sessionStatus, reconciledRemote[existingIdx])
    : (reconciledRemote[existingIdx].connectionId ?? null) !== (txTab.connectionId ?? null) ||
      (reconciledRemote[existingIdx].database ?? null) !== (txTab.database ?? null);
  if (incompatible) {
    // Keep the uncommitted transaction's live connection/database so restoration never orphans it.
    reconciledRemote[existingIdx] = {
      ...reconciledRemote[existingIdx],
      connectionId: txTab.connectionId,
      database: txTab.database,
    };
  }
}

export function clearRetainedSession(projectId: string, tabId: string): void {
  retainedSessions.delete(sessionRetentionKey(projectId, tabId));
}

export function isTabBusy(tab: EditorTab): boolean {
  return Boolean(tab.isExecuting || (tab.pendingSessionOps ?? 0) > 0);
}

export function getTabHistoryFileId(tab: EditorTab): string | null {
  if (tab.fileId) return tab.fileId;
  if (tab.externalPath) return tab.externalHistoryKey ?? null;
  return tab.tabId;
}

export function restoreScratchTabs(saved: PersistedEditorTab[], newSession: () => string): EditorTab[] {
  return saved
    .filter((item) => !item.fileId && !item.externalPath)
    .map((item) => ({
      ...item,
      fileId: null,
      externalPath: null,
      relativePath: undefined,
      content: item.content ?? '',
      savedContent: item.savedContent ?? item.content ?? '',
      sessionId: newSession(),
      sessionStatus: null,
      isExecuting: false,
      activeQueryId: null,
      queryResult: null,
      resultTarget: null,
      resultStale: false,
      activeResultSetIndex: 0,
      stagedByResult: {},
      explainPlan: null,
    }));
}

export async function restoreTabs(project: ProjectManifest, saved: PersistedEditorTab[], newSession: () => string) {
  const notices: string[] = [];
  const consumedKeys: string[] = [];
  const tabs = await Promise.all(saved.map(async (item): Promise<EditorTab | null> => {
    const retentionKey = sessionRetentionKey(project.id, item.tabId);
    const retained = retainedSessions.get(retentionKey);
    const canReuseSession = Boolean(retained && isSessionCompatibleWithTab(retained.sessionStatus, item));
    const hasRetainedTx = Boolean(canReuseSession && retained?.sessionStatus.inTransaction);
    const commitTab = (resolved: EditorTab): EditorTab => {
      if (canReuseSession) consumedKeys.push(retentionKey);
      return resolved;
    };
    const tab: EditorTab = {
      ...item, relativePath: item.relativePath ?? undefined,
      content: item.content ?? '', savedContent: item.savedContent ?? item.content ?? '',
      sessionId: canReuseSession ? retained!.sessionId : newSession(),
      sessionStatus: canReuseSession ? retained!.sessionStatus : null,
      isExecuting: false, activeQueryId: null,
      queryResult: null, resultTarget: null, resultStale: false, activeResultSetIndex: 0,
      stagedByResult: {}, explainPlan: null,
    };
    if (item.fileId) {
      const file = project.files.find((f) => f.id === item.fileId);
      if (!file) {
        if ((!item.isDirty || item.content == null) && !hasRetainedTx) return null;
        const recoveredContent = item.content ?? retained?.tab.content ?? '';
        notices.push(
          hasRetainedTx
            ? `Recovered active transaction for ${item.title} in a scratch tab.`
            : `Recovered edits to ${item.title} in a scratch tab.`
        );
        return commitTab({
          ...tab,
          fileId: null,
          relativePath: undefined,
          title: `Recovered: ${item.title}`,
          content: recoveredContent,
          savedContent: '',
          isDirty: Boolean(item.isDirty) || recoveredContent.length > 0,
        });
      }
      const disk = await api.getSqlFile(project.id, item.fileId);
      if (disk.recoveredFromBackup) notices.push(`Recovered ${file.displayName} from backup.`);
      const content = item.isDirty && item.content != null ? item.content : disk.content;
      return commitTab({ ...tab, title: file.displayName, relativePath: file.relativePath,
        content, savedContent: disk.content, isDirty: content !== disk.content });
    }
    if (item.externalPath) {
      try {
        const disk = await api.inspectExternalSqlFile(project.id, item.externalPath);
        const dirty = item.isDirty && item.content != null;
        if (dirty && item.savedContent != null && item.savedContent !== disk.content) {
          notices.push(`${item.title} changed on disk. Unsaved edits were preserved.`);
        }
        return commitTab({ ...tab, externalHistoryKey: disk.historyKey ?? item.externalHistoryKey,
          content: dirty ? tab.content : disk.content, savedContent: disk.content, isDirty: dirty });
      } catch {
        notices.push(`Could not open ${item.externalPath}.`);
        if (item.content == null && !hasRetainedTx) return null;
        const recoveredContent = item.content ?? retained?.tab.content ?? '';
        return commitTab({
          ...tab,
          ...(hasRetainedTx && item.content == null ? { externalPath: null, title: `Recovered: ${item.title}` } : {}),
          content: recoveredContent,
          isDirty: true,
        });
      }
    }
    return commitTab(tab);
  }));
  return {
    tabs: tabs.filter((tab) => tab !== null),
    notices,
    // Caller invokes this only when the restore is actually committed (not cancelled/superseded).
    consumeRetainedSessions: () => {
      for (const key of consumedKeys) retainedSessions.delete(key);
    },
  };
}

function normalizePersistedTab(tab: PersistedEditorTab): PersistedEditorTab {
  const isScratchOrDirty = Boolean(tab.isDirty) || (!tab.fileId && !tab.externalPath);
  return {
    tabId: tab.tabId,
    fileId: tab.fileId ?? null,
    externalPath: tab.externalPath ?? null,
    externalHistoryKey: tab.externalHistoryKey ?? null,
    title: tab.title,
    relativePath: tab.relativePath ?? null,
    isDirty: Boolean(tab.isDirty),
    isPinned: Boolean(tab.isPinned),
    connectionId: tab.connectionId ?? null,
    database: tab.database ?? null,
    selectedStatementIndices: tab.selectedStatementIndices ?? [],
    historyQueryIds: tab.historyQueryIds ?? [],
    historyScope: tab.historyScope ?? 'tab',
    bottomTab: tab.bottomTab ?? 'results',
    ...(isScratchOrDirty
      ? { content: tab.content ?? '', savedContent: tab.savedContent ?? tab.content ?? '' }
      : {}),
  };
}

function canonicalTabsJson(tabs: PersistedEditorTab[]): string {
  // Exclude savedContent and execution-only/transient fields (historyQueryIds, bottomTab) from
  // conflict-change detection so disk refreshes or running queries do not falsely look like local editor edits.
  return JSON.stringify(
    tabs.map((raw) => {
      const {
        savedContent: _ignoredSaved,
        historyQueryIds: _ignoredHistory,
        bottomTab: _ignoredBottomTab,
        ...rest
      } = normalizePersistedTab(raw);
      return rest;
    })
  );
}

function serializeTab(tab: EditorTab): PersistedEditorTab {
  const { tabId, fileId, externalPath, externalHistoryKey, title, relativePath, isDirty, isPinned,
    connectionId, database, selectedStatementIndices, historyQueryIds, historyScope, bottomTab } = tab;
  return normalizePersistedTab({
    tabId, fileId, externalPath, externalHistoryKey, title, relativePath, isDirty, isPinned,
    connectionId, database, selectedStatementIndices, historyQueryIds, historyScope, bottomTab,
    ...(isDirty || (!fileId && !externalPath) ? { content: tab.content, savedContent: tab.savedContent } : {}),
  });
}

function settings(s: WorkspaceState) {
  const { showLeftSidebar, showBottomPanel, showAiPanel, showEditorToolbar, sidebarWidth, aiWidth,
    editorHeight, sqlFilesViewMode, appearanceMode, colorTheme, editorFontSize, editorWordWrap,
    editorMinimap, tablesCollapsedByDefault, gridPageSize, aiExposureMode, keybindings } = s;
  return {
    layout: { showLeftSidebar, showBottomPanel, showAiPanel, showEditorToolbar, sidebarWidth, aiWidth, editorHeight },
    preferences: { sqlFilesViewMode, appearanceMode, colorTheme, editorFontSize, editorWordWrap,
      editorMinimap, tablesCollapsedByDefault, gridPageSize, aiExposureMode, keybindings },
  };
}

function snapshot(
  s: WorkspaceState,
  deferredRemote?: Map<string, { reconciledRemote: PersistedEditorTab[]; remoteActive?: string | null }>
): WorkspaceStateSnapshot {
  const tabsByProject = { ...s.preservedTabsByProject };
  const activeTabIdByProject = { ...s.activeTabIdByProject };
  const activeKey = s.activeProjectId ?? PROJECTLESS_WORKSPACE_KEY;
  for (const [id, tabs] of Object.entries(s.tabsByProject)) {
    if (id === activeKey) continue;
    const deferred = deferredRemote?.get(id);
    if (deferred) {
      tabsByProject[id] = deferred.reconciledRemote;
      if (deferred.remoteActive !== undefined) activeTabIdByProject[id] = deferred.remoteActive;
    } else {
      tabsByProject[id] = tabs.map(serializeTab);
    }
  }
  if (
    s.activeProjectId ||
    s.tabs.length > 0 ||
    Object.prototype.hasOwnProperty.call(tabsByProject, PROJECTLESS_WORKSPACE_KEY) ||
    Object.prototype.hasOwnProperty.call(s.tabsByProject, PROJECTLESS_WORKSPACE_KEY)
  ) {
    tabsByProject[activeKey] = s.tabs.map(serializeTab);
    activeTabIdByProject[activeKey] = s.activeTabId;
  }
  return { version: 1, activeProjectId: s.activeProjectId, ...settings(s), tabsByProject, activeTabIdByProject };
}

function boundedDebounce(run: () => void, delay: number, maxWait: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  function cancel() {
    clearTimeout(timer);
    clearTimeout(deadline);
    deadline = undefined;
  }
  function fire() {
    cancel();
    run();
  }
  return {
    cancel,
    schedule() {
      clearTimeout(timer);
      timer = setTimeout(fire, delay);
      deadline ??= setTimeout(fire, maxWait);
    },
  };
}

export function installWorkspacePersistence(store: StoreApi<WorkspaceState>) {
  const get = store.getState;
  let inFlight: Promise<void> | undefined;
  let pendingFlush = false;
  let lastAcknowledgedTabs: Record<string, string> = {};
  let acknowledgedSeqByProject: Record<string, number> = {};
  let ackSeq = 0;
  // Projects whose 409 cache eviction was deferred while a tab had an in-flight query/transaction request.
  const deferredRemote = new Map<
    string,
    {
      baselineLocalJson: string;
      rawRemoteTabs: PersistedEditorTab[];
      reconciledRemote: PersistedEditorTab[];
      remoteActive?: string | null;
    }
  >();
  const sync = boundedDebounce(() => void flushWorkspaceState(), 1000, 8000);

  function setProjectAcknowledged(projId: string, canonicalJson: string) {
    lastAcknowledgedTabs[projId] = canonicalJson;
    acknowledgedSeqByProject[projId] = ++ackSeq;
  }

  function retainLiveSessionsIntoRemote(
    projId: string,
    liveTabs: EditorTab[],
    remoteTabs: PersistedEditorTab[],
    mergeHistoryQueryIds = false
  ): PersistedEditorTab[] {
    const reconciledRemote = [...remoteTabs];
    for (const liveTab of liveTabs) {
      if (mergeHistoryQueryIds && liveTab.historyQueryIds?.length) {
        const idx = reconciledRemote.findIndex((t) => t.tabId === liveTab.tabId);
        if (idx >= 0) {
          const existingIds = reconciledRemote[idx].historyQueryIds ?? [];
          const mergedIds = Array.from(new Set([...existingIds, ...liveTab.historyQueryIds]));
          if (mergedIds.length !== existingIds.length) {
            reconciledRemote[idx] = { ...reconciledRemote[idx], historyQueryIds: mergedIds };
          }
        }
      }
      if (!liveTab.sessionId || !(liveTab.sessionStatus?.isOpen || liveTab.sessionStatus?.inTransaction)) {
        continue;
      }
      const serializedLive = serializeTab(liveTab);
      reconcileActiveTransactionTab(reconciledRemote, liveTab.sessionStatus, serializedLive);
      const matched = reconciledRemote.find((t) => t.tabId === liveTab.tabId);
      if (matched && isSessionCompatibleWithTab(liveTab.sessionStatus, matched)) {
        retainedSessions.set(sessionRetentionKey(projId, liveTab.tabId), {
          sessionId: liveTab.sessionId,
          sessionStatus: liveTab.sessionStatus,
          tab: serializedLive,
        });
      }
    }
    return reconciledRemote;
  }

  function recordAcknowledged(
    tabsByProject: Record<string, PersistedEditorTab[]>,
    expectedSeqByProject?: Record<string, number>
  ) {
    for (const [projId, tabs] of Object.entries(tabsByProject)) {
      if (
        expectedSeqByProject &&
        (acknowledgedSeqByProject[projId] ?? 0) !== (expectedSeqByProject[projId] ?? 0)
      ) {
        // A newer restore/reconciliation updated this project's baseline while the save was in flight.
        continue;
      }
      setProjectAcknowledged(projId, canonicalTabsJson(tabs));
    }
    if (!expectedSeqByProject) {
      for (const projId of Object.keys(lastAcknowledgedTabs)) {
        if (!Object.prototype.hasOwnProperty.call(tabsByProject, projId)) {
          delete lastAcknowledgedTabs[projId];
          delete acknowledgedSeqByProject[projId];
        }
      }
    }
  }

  async function writeSnapshot() {
    for (let attempt = 0; attempt < 2 && get().workspaceHydrated; attempt++) {
      const state = snapshot(get(), deferredRemote);
      const seqBeforeSave = { ...acknowledgedSeqByProject };
      try {
        const saved = await api.saveWorkspaceState(state, get().workspaceRevision);
        recordAcknowledged(state.tabsByProject, seqBeforeSave);
        store.setState({ workspaceRevision: saved.revision });
        return;
      } catch (error) {
        const conflict = error as { status?: number; revision?: number; conflictState?: WorkspaceStateSnapshot | null };
        if (conflict?.status === 409 && typeof conflict.revision === 'number') {
          const current = get();
          const activeKey = current.activeProjectId ?? PROJECTLESS_WORKSPACE_KEY;
          const mergedPreserved = { ...current.preservedTabsByProject };
          const mergedTabsByProject = { ...current.tabsByProject };
          const mergedActiveTabIds = { ...current.activeTabIdByProject };
          const remoteTabsMap = conflict.conflictState?.tabsByProject;
          const remoteActiveMap = conflict.conflictState?.activeTabIdByProject;
          if (remoteTabsMap) {
            for (const [projId, remoteTabs] of Object.entries(remoteTabsMap)) {
              if (projId === activeKey) continue;
              const hasLocalCached = Object.prototype.hasOwnProperty.call(current.tabsByProject, projId);
              const localCached = hasLocalCached ? current.tabsByProject[projId] : undefined;
              const remoteJson = canonicalTabsJson(remoteTabs);
              const remoteActive =
                remoteActiveMap && Object.prototype.hasOwnProperty.call(remoteActiveMap, projId)
                  ? remoteActiveMap[projId]
                  : undefined;

              if (localCached) {
                const localJson = canonicalTabsJson(localCached.map(serializeTab));
                const localActive = current.activeTabIdByProject[projId] ?? null;
                const remoteMatchesLocalTabs = localJson === remoteJson;
                const remoteMatchesActive =
                  remoteActive === undefined || remoteActive === localActive;
                if (remoteMatchesLocalTabs) {
                  // Remote tabs are canonically identical: keep live tabs & active DB sessions/transactions intact,
                  // while merging any remote-only historyQueryIds so the retry never drops remote query history.
                  const remoteById = new Map(remoteTabs.map((t) => [t.tabId, t]));
                  let historyMerged = false;
                  const updatedLocal = localCached.map((liveTab) => {
                    const remoteIds = remoteById.get(liveTab.tabId)?.historyQueryIds;
                    if (!remoteIds?.length) return liveTab;
                    const existingIds = liveTab.historyQueryIds ?? [];
                    const combined = Array.from(new Set([...existingIds, ...remoteIds]));
                    if (combined.length === existingIds.length) return liveTab;
                    historyMerged = true;
                    return { ...liveTab, historyQueryIds: combined };
                  });
                  if (historyMerged) {
                    mergedTabsByProject[projId] = updatedLocal;
                  }
                  deferredRemote.delete(projId);
                  setProjectAcknowledged(projId, remoteJson);
                  if (!remoteMatchesActive) {
                    mergedActiveTabIds[projId] = remoteActive ?? null;
                  }
                  continue;
                }
                const isDeferred = deferredRemote.get(projId)?.baselineLocalJson === localJson;
                const unchangedLocal = localJson === lastAcknowledgedTabs[projId] || isDeferred;
                if (!unchangedLocal) {
                  deferredRemote.delete(projId);
                  continue;
                }
                if (localCached.some(isTabBusy)) {
                  // Defer cache eviction while a query, BEGIN/COMMIT/ROLLBACK, grid apply, or session reset is
                  // still in flight so updateProjectTab can deliver the resulting sessionStatus once it completes.
                  const reconciledRemote = [...remoteTabs];
                  for (const liveTab of localCached) {
                    if (liveTab.historyQueryIds?.length) {
                      const idx = reconciledRemote.findIndex((t) => t.tabId === liveTab.tabId);
                      if (idx >= 0) {
                        const existingIds = reconciledRemote[idx].historyQueryIds ?? [];
                        const mergedIds = Array.from(new Set([...existingIds, ...liveTab.historyQueryIds]));
                        if (mergedIds.length !== existingIds.length) {
                          reconciledRemote[idx] = { ...reconciledRemote[idx], historyQueryIds: mergedIds };
                        }
                      }
                    }
                    if (isTabBusy(liveTab) || liveTab.sessionStatus?.inTransaction) {
                      reconcileActiveTransactionTab(
                        reconciledRemote,
                        liveTab.sessionStatus ?? null,
                        serializeTab(liveTab),
                        isTabBusy(liveTab)
                      );
                    }
                  }
                  deferredRemote.set(projId, {
                    baselineLocalJson: localJson,
                    rawRemoteTabs: remoteTabs,
                    reconciledRemote,
                    remoteActive,
                  });
                  setProjectAcknowledged(projId, canonicalTabsJson(reconciledRemote));
                  continue;
                }
                deferredRemote.delete(projId);
                // Retain live sessions/transactions for tabs still present in remoteTabs,
                // and preserve any tab with an active uncommitted local transaction + its connection/database.
                const reconciledRemote = retainLiveSessionsIntoRemote(projId, localCached, remoteTabs, true);
                delete mergedTabsByProject[projId];
                mergedPreserved[projId] = reconciledRemote;
                setProjectAcknowledged(projId, canonicalTabsJson(reconciledRemote));
                if (remoteActive !== undefined) mergedActiveTabIds[projId] = remoteActive;
              } else {
                const hasPreserved = Object.prototype.hasOwnProperty.call(current.preservedTabsByProject, projId);
                const wasAcknowledged = Object.prototype.hasOwnProperty.call(lastAcknowledgedTabs, projId);
                // If this project existed in the last acknowledged state but was explicitly removed locally, do not resurrect it.
                if (!hasPreserved && wasAcknowledged) continue;
                const reconciledRemote = [...remoteTabs];
                const prefix = `${projId}::`;
                for (const [rKey, entry] of retainedSessions.entries()) {
                  if (!rKey.startsWith(prefix)) continue;
                  reconcileActiveTransactionTab(reconciledRemote, entry.sessionStatus, entry.tab);
                }
                mergedPreserved[projId] = reconciledRemote;
                setProjectAcknowledged(projId, canonicalTabsJson(reconciledRemote));
                if (remoteActive !== undefined) mergedActiveTabIds[projId] = remoteActive;
              }
            }
          }
          store.setState({
            workspaceRevision: conflict.revision,
            preservedTabsByProject: mergedPreserved,
            tabsByProject: mergedTabsByProject,
            activeTabIdByProject: mergedActiveTabIds,
          });
          if (!attempt) continue;
        }
        get().setStatusMessage(`Workspace backup failed: ${error}`);
        return;
      }
    }
  }

  function flushWorkspaceState(): Promise<void> {
    sync.cancel();
    if (!get().workspaceHydrated || !api.saveWorkspaceState) return Promise.resolve();
    if (inFlight) {
      pendingFlush = true;
      return inFlight;
    }
    inFlight = (async () => {
      try {
        do {
          pendingFlush = false;
          await writeSnapshot();
        } while (pendingFlush);
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  }

  // Keep just the newest buffer per tab, even across project switches.
  const drafts = new Map<string, { projectId: string; tab: EditorTab }>();
  const autosave = boundedDebounce(() => void flushDrafts(), 1500, 10000);
  let writingDrafts: Promise<void> | undefined;
  async function flushDrafts(): Promise<void> {
    autosave.cancel();
    if (writingDrafts) {
      await writingDrafts;
      return flushDrafts();
    }
    if (!drafts.size || !get().workspaceHydrated) return;
    const batch = Array.from(drafts);
    drafts.clear();
    writingDrafts = Promise.all(batch.map(async ([key, draft]) => {
      const { projectId, tab } = draft;
      const historyId = getTabHistoryFileId(tab);
      if (!historyId) return;
      try {
        await api.recordAutosaveSnapshot(projectId, historyId, tab.content);
      } catch (error) {
        if (!drafts.has(key)) drafts.set(key, draft);
        get().setStatusMessage(`Could not back up ${tab.title}: ${error}`);
      }
    })).then(() => { writingDrafts = undefined; });
    await writingDrafts;
  }

  store.subscribe((s, prev) => {
    if (!s.workspaceHydrated) {
      sync.cancel();
      autosave.cancel();
      drafts.clear();
      lastAcknowledgedTabs = {};
      acknowledgedSeqByProject = {};
      retainedSessions.clear();
      deferredRemote.clear();
      return;
    }
    if (!prev.workspaceHydrated) {
      recordAcknowledged(snapshot(s, deferredRemote).tabsByProject);
    }

    // Complete any deferred 409 evictions once in-flight queries/transactions on that inactive project settle.
    if (deferredRemote.size > 0) {
      let nextTabsByProject: Record<string, EditorTab[]> | undefined;
      let nextPreserved: Record<string, PersistedEditorTab[]> | undefined;
      let nextActiveByProject: Record<string, string | null> | undefined;
      for (const [projId, entry] of Array.from(deferredRemote.entries())) {
        if (s.activeProjectId === projId) {
          // Leave deferred entry for selectProject to merge into the reactivated project's live tabs.
          continue;
        }
        const cached = s.tabsByProject[projId];
        if (!cached) {
          deferredRemote.delete(projId);
          continue;
        }
        if (cached.some(isTabBusy)) continue;
        deferredRemote.delete(projId);
        const reconciledRemote = retainLiveSessionsIntoRemote(projId, cached, entry.rawRemoteTabs, true);
        nextTabsByProject ??= { ...s.tabsByProject };
        delete nextTabsByProject[projId];
        nextPreserved ??= { ...s.preservedTabsByProject };
        nextPreserved[projId] = reconciledRemote;
        if (entry.remoteActive !== undefined) {
          nextActiveByProject ??= { ...s.activeTabIdByProject };
          nextActiveByProject[projId] = entry.remoteActive;
        }
        setProjectAcknowledged(projId, canonicalTabsJson(reconciledRemote));
      }
      if (nextTabsByProject && nextPreserved) {
        store.setState({
          tabsByProject: nextTabsByProject,
          preservedTabsByProject: nextPreserved,
          ...(nextActiveByProject ? { activeTabIdByProject: nextActiveByProject } : {}),
        });
      }
    }

    const tabsChanged = s.tabs !== prev.tabs || s.tabsByProject !== prev.tabsByProject;
    if (!prev.workspaceHydrated || tabsChanged || s.activeProjectId !== prev.activeProjectId ||
        s.activeTabId !== prev.activeTabId || s.activeTabIdByProject !== prev.activeTabIdByProject ||
        JSON.stringify(settings(s)) !== JSON.stringify(settings(prev))) sync.schedule();

    if (!api.recordAutosaveSnapshot || (!tabsChanged && prev.workspaceHydrated)) return;
    const activeKey = s.activeProjectId ?? PROJECTLESS_WORKSPACE_KEY;
    const prevKey = prev.activeProjectId ?? PROJECTLESS_WORKSPACE_KEY;
    const projects = { ...s.tabsByProject, [activeKey]: s.tabs };
    for (const [id, tabs] of Object.entries(projects)) {
      const previous = prev.workspaceHydrated
        ? (id === prevKey ? prev.tabs : prev.tabsByProject[id]) : undefined;
      if (previous === tabs) continue;
      const before = new Map(previous?.map((tab) => [tab.tabId, tab]));
      for (const tab of tabs) {
        const old = before.get(tab.tabId);
        const key = JSON.stringify([id, tab.tabId]);
        if (old && getTabHistoryFileId(old) !== getTabHistoryFileId(tab)) drafts.delete(key);
        if (old?.content === tab.content && old.isDirty === tab.isDirty) continue;
        if (!tab.isDirty && (tab.fileId || tab.externalPath)) {
          drafts.delete(key);
          continue;
        }
        if (!getTabHistoryFileId(tab)) continue;
        drafts.set(key, { projectId: id, tab });
        autosave.schedule();
      }
    }
  });

  function acknowledgeRestoredProject(projectId: string, restoredTabs: EditorTab[]) {
    if (!get().workspaceHydrated) return;
    setProjectAcknowledged(projectId, canonicalTabsJson(restoredTabs.map(serializeTab)));
  }

  function peekDeferredRemote(projectId: string) {
    return deferredRemote.get(projectId);
  }

  function clearDeferredRemote(projectId: string) {
    deferredRemote.delete(projectId);
  }

  return {
    acknowledgeRestoredProject,
    peekDeferredRemote,
    clearDeferredRemote,
    flushWorkspaceState,
    flushDrafts,
    flushAllBackups: async () => { await Promise.all([flushWorkspaceState(), flushDrafts()]); },
  };
}
