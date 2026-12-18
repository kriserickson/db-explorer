import { useColorMode } from '../utils/appearance';
import { useEffect, useRef, useState } from 'react';
import { DiffEditor } from '@monaco-editor/react';
import { BookmarkPlus, ExternalLink, History, RotateCcw, Trash2, X } from 'lucide-react';
import { api } from '../api/client';
import type { FileHistoryItem } from '../api/types';
import { confirmDialog, promptDialog } from '../store/useDialogStore';
import { FlatSelect } from './FlatSelect';
import { PROJECTLESS_WORKSPACE_KEY, useWorkspaceStore, type EditorTab } from '../store/useWorkspaceStore';

function isCurrentProjectKey(activeProjectId: string | null, projectId: string): boolean {
  return activeProjectId === projectId || (activeProjectId === null && projectId === PROJECTLESS_WORKSPACE_KEY);
}

function findMatchingTab(
  tabs: EditorTab[],
  tabsByProject: Record<string, EditorTab[]>,
  activeProjectId: string | null,
  projectId: string,
  fileId: string,
  tabId?: string | null,
  isTrackedFile = true
): EditorTab | null {
  const list = isCurrentProjectKey(activeProjectId, projectId) ? tabs : (tabsByProject[projectId] ?? []);
  if (tabId) {
    const byTabId = list.find((t) => t.tabId === tabId);
    if (byTabId) return byTabId;
  }
  if (isTrackedFile) {
    return list.find((t) => t.fileId === fileId) ?? null;
  }
  return list.find((t) => t.tabId === fileId || t.externalHistoryKey === fileId) ?? null;
}

export function FileHistoryModal() {
  const editorTheme = useColorMode() === 'dark' ? 'vs-dark' : 'light';
  const {
    activeProjectId,
    historyTarget,
    tabs,
    tabsByProject,
    openHistoryModal,
    openScratchTab,
    setStatusMessage,
  } = useWorkspaceStore();

  const [items, setItems] = useState<FileHistoryItem[]>([]);
  const [leftId, setLeftId] = useState<number | null>(null);
  const [loadedLeft, setLoadedLeft] = useState<{ id: number; content: string } | null>(null);
  const [rightTarget, setRightTarget] = useState<'current' | number>('current');
  const [loadedRight, setLoadedRight] = useState<{ target: 'current' | number; content: string } | null>(null);
  const [currentContent, setCurrentContent] = useState<string>('');
  const [loadingList, setLoadingList] = useState(false);

  // Monotonic sequence counters prevent out-of-order fetch responses from showing stale revisions
  const loadListSeq = useRef(0);
  const leftReqSeq = useRef(0);
  const rightReqSeq = useRef(0);

  const openTabForTarget = historyTarget
    ? findMatchingTab(
        tabs,
        tabsByProject,
        activeProjectId,
        historyTarget.projectId,
        historyTarget.fileId,
        historyTarget.tabId,
        historyTarget.isTrackedFile
      )
    : null;

  const loadHistory = async () => {
    if (!historyTarget) return;
    const { projectId, fileId, tabId, isTrackedFile } = historyTarget;
    const seq = ++loadListSeq.current;
    setLoadingList(true);
    setLoadedLeft(null);
    setLoadedRight(null);

    try {
      const state = useWorkspaceStore.getState();
      const liveTab = findMatchingTab(
        state.tabs,
        state.tabsByProject,
        state.activeProjectId,
        projectId,
        fileId,
        tabId,
        isTrackedFile
      );

      const [history, fileRes] = await Promise.all([
        api.listFileHistory(projectId, fileId),
        liveTab
          ? Promise.resolve({ content: liveTab.content })
          : isTrackedFile
            ? api.getSqlFile(projectId, fileId)
            : Promise.resolve({ content: '' }),
      ]);
      if (seq !== loadListSeq.current) return;

      setItems(history);
      setCurrentContent(fileRes.content);
      setRightTarget('current');
      setLoadedRight({ target: 'current', content: fileRes.content });

      if (history.length > 0) {
        const initial = history.length > 1 ? history[1].id : history[0].id;
        setLeftId(initial);
        const lSeq = ++leftReqSeq.current;
        const detail = await api.getHistoryDetail(initial);
        if (seq === loadListSeq.current && lSeq === leftReqSeq.current) {
          setLoadedLeft({ id: initial, content: detail.content });
        }
      } else {
        setLeftId(null);
        setLoadedLeft(null);
      }
    } catch (err) {
      if (seq === loadListSeq.current) {
        setStatusMessage(`Could not load history: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (seq === loadListSeq.current) {
        setLoadingList(false);
      }
    }
  };

  useEffect(() => {
    if (!historyTarget) return;
    void loadHistory();
  }, [historyTarget?.projectId, historyTarget?.fileId, historyTarget?.tabId]);

  if (!historyTarget) return null;

  const { projectId, fileId, tabId, title, isTrackedFile } = historyTarget;
  const leftReady = leftId !== null && loadedLeft !== null && loadedLeft.id === leftId;
  const rightReady = loadedRight !== null && loadedRight.target === rightTarget;

  const handleSelectLeft = async (id: number) => {
    setLeftId(id);
    const seq = ++leftReqSeq.current;
    const detail = await api.getHistoryDetail(id);
    if (seq === leftReqSeq.current) {
      setLoadedLeft({ id, content: detail.content });
    }
  };

  const handleSelectRight = async (val: string) => {
    if (val === 'current') {
      rightReqSeq.current++;
      setRightTarget('current');
      setLoadedRight({ target: 'current', content: currentContent });
      return;
    }
    const id = Number(val);
    setRightTarget(id);
    const seq = ++rightReqSeq.current;
    const detail = await api.getHistoryDetail(id);
    if (seq === rightReqSeq.current) {
      setLoadedRight({ target: id, content: detail.content });
    }
  };

  const handleRevert = async () => {
    if (!leftReady || !leftId) return;
    const ok = await confirmDialog({
      title: isTrackedFile ? 'Revert File to Snapshot?' : 'Revert Editor Buffer to Snapshot?',
      message: isTrackedFile
        ? `Replace "${title}" with snapshot #${leftId}? Your current editor buffer will be saved as a pre-revert snapshot first so you can undo.`
        : `Replace the editor buffer for "${title}" with snapshot #${leftId}? Your current buffer will be saved as a pre-revert snapshot first.`,
      confirmLabel: isTrackedFile ? 'Revert File' : 'Revert Buffer',
    });
    if (!ok) return;

    const state = useWorkspaceStore.getState();
    const liveTab = findMatchingTab(
      state.tabs,
      state.tabsByProject,
      state.activeProjectId,
      projectId,
      fileId,
      tabId,
      isTrackedFile
    );
    const liveBuffer = liveTab?.content ?? currentContent;

    if (isTrackedFile) {
      const reverted = await api.revertSqlFile(projectId, fileId, leftId, liveBuffer);
      useWorkspaceStore.setState((s) => {
        const updateList = (list: EditorTab[]) =>
          list.map((t) =>
            t.fileId === fileId
              ? { ...t, content: reverted.content, savedContent: reverted.content, isDirty: false }
              : t
          );
        const isCurrent = isCurrentProjectKey(s.activeProjectId, projectId);
        const nextTabs = isCurrent ? updateList(s.tabs) : s.tabs;
        const nextProjTabs = updateList(s.tabsByProject[projectId] ?? (isCurrent ? s.tabs : []));
        return {
          tabs: nextTabs,
          ...(s.activeProjectId !== null || projectId !== PROJECTLESS_WORKSPACE_KEY
            ? { tabsByProject: { ...s.tabsByProject, [projectId]: nextProjTabs } }
            : {}),
        };
      });
      setStatusMessage(`Reverted "${title}" to snapshot #${leftId} (pre-revert backup saved)`);
    } else {
      const reverted = await api.revertDraftSnapshot(projectId, fileId, leftId, liveBuffer);
      useWorkspaceStore.setState((s) => {
        const matches = (t: EditorTab) =>
          (tabId && t.tabId === tabId) || t.tabId === fileId || t.externalHistoryKey === fileId;
        const updateList = (list: EditorTab[]) =>
          list.map((t) =>
            matches(t)
              ? { ...t, content: reverted.content, isDirty: reverted.content !== t.savedContent }
              : t
          );
        const isCurrent = isCurrentProjectKey(s.activeProjectId, projectId);
        const nextTabs = isCurrent ? updateList(s.tabs) : s.tabs;
        const nextProjTabs = updateList(s.tabsByProject[projectId] ?? (isCurrent ? s.tabs : []));
        return {
          tabs: nextTabs,
          ...(s.activeProjectId !== null || projectId !== PROJECTLESS_WORKSPACE_KEY
            ? { tabsByProject: { ...s.tabsByProject, [projectId]: nextProjTabs } }
            : {}),
        };
      });
      setStatusMessage(`Reverted "${title}" to snapshot #${leftId} (pre-revert backup saved)`);
    }
    openHistoryModal(null);
  };

  const handleRestoreAsNewTab = () => {
    if (!leftReady || !loadedLeft) return;
    openScratchTab({
      projectId: projectId === PROJECTLESS_WORKSPACE_KEY ? null : projectId,
      title: `${openTabForTarget?.title ?? title} (#${loadedLeft.id})`,
      content: loadedLeft.content,
      connectionId: openTabForTarget?.connectionId ?? null,
      database: openTabForTarget?.database ?? null,
    });
    setStatusMessage(`Opened snapshot #${loadedLeft.id} in a new scratch tab`);
    openHistoryModal(null);
  };

  const handleCreateCheckpoint = async () => {
    const res = await promptDialog({
      title: 'Save Named Checkpoint',
      message: 'Named checkpoints are kept permanently when pruning old auto-snapshots.',
      fields: [
        { key: 'label', label: 'Checkpoint Label', placeholder: 'e.g. Working baseline', required: true },
      ],
      confirmLabel: 'Save Checkpoint',
    });
    if (!res?.label.trim()) return;
    await api.createCheckpoint(projectId, fileId, currentContent, res.label.trim());
    setStatusMessage(`Saved checkpoint "${res.label.trim()}"`);
    await loadHistory();
  };

  const handlePrune = async () => {
    const ok = await confirmDialog({
      title: 'Prune Old Auto-Snapshots?',
      message: 'Keep the 50 most recent auto-snapshots plus ALL named checkpoints for this file?',
      confirmLabel: 'Prune History',
      destructive: true,
    });
    if (!ok) return;
    const res = await api.pruneFileHistory(projectId, fileId, 50);
    setStatusMessage(`Pruned ${res.deletedCount} old snapshot(s); ${res.remainingCount} remaining`);
    await loadHistory();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-xs">
      <div className="flex h-[84vh] w-[90vw] max-w-6xl flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-zinc-100">
            <History className="h-4 w-4 shrink-0 text-sky-400" />
            <span className="truncate">Local SQL History &amp; Diff — {title}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              onClick={() => void handleCreateCheckpoint()}
              className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700"
              title="Save a permanent labeled checkpoint of the current version"
            >
              <BookmarkPlus className="h-3.5 w-3.5 text-amber-400" />
              New Checkpoint
            </button>
            <button
              onClick={handleRestoreAsNewTab}
              disabled={!leftReady}
              className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
              title="Open the selected snapshot in a new scratch tab without touching this file"
            >
              <ExternalLink className="h-3.5 w-3.5 text-sky-400" />
              Open as New Tab
            </button>
            <button
              onClick={() => void handleRevert()}
              disabled={!leftReady}
              className="flex items-center gap-1.5 rounded bg-sky-600 px-3 py-1 font-medium text-white hover:bg-sky-500 disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Revert to Selected
            </button>
            <button
              onClick={() => void handlePrune()}
              className="rounded border border-zinc-800 p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-red-400"
              title="Prune old auto-snapshots (keeps all checkpoints + latest 50 auto-snapshots)"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={() => openHistoryModal(null)}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* Snapshot List */}
          <div className="w-76 shrink-0 overflow-y-auto border-r border-zinc-800 bg-zinc-900/50 p-2 text-xs">
            {loadingList && <div className="p-2 text-zinc-500">Loading snapshots…</div>}
            {!loadingList && items.length === 0 && <div className="p-2 text-zinc-500">No history recorded yet.</div>}
            {items.map((item) => {
              const isCheckpoint = item.trigger === 'checkpoint';
              return (
                <button
                  key={item.id}
                  onClick={() => void handleSelectLeft(item.id)}
                  className={`mb-1 w-full rounded border px-2.5 py-2 text-left transition ${
                    leftId === item.id
                      ? 'border-sky-500/60 bg-sky-500/15 text-sky-200'
                      : 'border-transparent bg-zinc-900/60 text-zinc-300 hover:bg-zinc-800'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] uppercase ${
                        isCheckpoint
                          ? 'bg-amber-500/20 text-amber-300'
                          : 'bg-zinc-800 text-zinc-300'
                      }`}
                    >
                      {item.trigger}
                    </span>
                    <span className="text-[10px] text-zinc-500">#{item.id}</span>
                  </div>
                  {item.label && <div className="mt-1 truncate font-medium">{item.label}</div>}
                  <div className="mt-0.5 text-[10px] text-zinc-500">
                    {new Date(item.createdAt).toLocaleString()} · {item.sizeBytes} B
                  </div>
                </button>
              );
            })}
          </div>

          {/* Side-by-side Diff with Compare-Any-Two Selector */}
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/40 px-4 py-1.5 text-[11px] text-zinc-400">
              <span>
                Left: Snapshot {leftId ? `#${leftId}` : '—'}
                {leftId !== null && !leftReady ? ' (loading…)' : ''}
              </span>
              <div className="flex items-center gap-2">
                <span>Right (Compare against):</span>
                <FlatSelect
                  size="xs"
                  className="w-56"
                  buttonClassName="bg-zinc-950"
                  value={String(rightTarget)}
                  onChange={(v) => void handleSelectRight(v)}
                  options={[
                    { value: 'current', label: 'Current Editor Version' },
                    ...items.map((item) => ({
                      value: String(item.id),
                      label: `#${item.id} (${item.trigger})${item.label ? ` — ${item.label}` : ''}`,
                    })),
                  ]}
                />
                {!rightReady && <span className="text-zinc-500">(loading…)</span>}
              </div>
            </div>
            <div className="min-h-0 flex-1">
              {leftReady && rightReady ? (
                <DiffEditor
                  height="100%"
                  language="sql"
                  theme={editorTheme}
                  original={loadedLeft.content}
                  modified={loadedRight.content}
                  options={{
                    contextmenu: false,
                    readOnly: true,
                    renderSideBySide: true,
                    minimap: { enabled: false },
                    fontSize: 13,
                  }}
                />
              ) : !loadingList && items.length === 0 ? (
                <div className="flex h-full items-center justify-center text-xs text-zinc-500">
                  No snapshots recorded yet. Save, run a query, or create a checkpoint to start tracking history.
                </div>
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-zinc-500">
                  Loading revision diff…
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
