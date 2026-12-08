import { useEffect, useState } from 'react';
import { DiffEditor } from '@monaco-editor/react';
import { BookmarkPlus, ExternalLink, History, RotateCcw, Trash2, X } from 'lucide-react';
import { api } from '../api/client';
import type { FileHistoryItem } from '../api/types';
import { confirmDialog, promptDialog } from '../store/useDialogStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

export function FileHistoryModal() {
  const {
    activeProjectId,
    historyFileId,
    tabs,
    openHistoryModal,
    openScratchTab,
    setStatusMessage,
  } = useWorkspaceStore();

  const [items, setItems] = useState<FileHistoryItem[]>([]);
  const [leftId, setLeftId] = useState<number | null>(null);
  const [rightTarget, setRightTarget] = useState<'current' | number>('current');
  const [leftContent, setLeftContent] = useState<string>('');
  const [rightContent, setRightContent] = useState<string>('');
  const [currentContent, setCurrentContent] = useState<string>('');
  const [loading, setLoading] = useState(false);

  const openTabForFile = tabs.find((t) => t.fileId === historyFileId) ?? null;

  const loadHistory = async () => {
    if (!activeProjectId || !historyFileId) return;
    setLoading(true);
    try {
      const [history, fileRes] = await Promise.all([
        api.listFileHistory(activeProjectId, historyFileId),
        openTabForFile
          ? Promise.resolve({ content: openTabForFile.content })
          : api.getSqlFile(activeProjectId, historyFileId),
      ]);
      setItems(history);
      setCurrentContent(fileRes.content);
      setRightTarget('current');
      setRightContent(fileRes.content);

      if (history.length > 0) {
        const initial = history.length > 1 ? history[1].id : history[0].id;
        setLeftId(initial);
        const detail = await api.getHistoryDetail(initial);
        setLeftContent(detail.content);
      } else {
        setLeftId(null);
        setLeftContent('');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!activeProjectId || !historyFileId) return;
    void loadHistory();
  }, [activeProjectId, historyFileId]);

  if (!historyFileId || !activeProjectId) return null;

  const handleSelectLeft = async (id: number) => {
    setLeftId(id);
    const detail = await api.getHistoryDetail(id);
    setLeftContent(detail.content);
  };

  const handleSelectRight = async (val: string) => {
    if (val === 'current') {
      setRightTarget('current');
      setRightContent(currentContent);
      return;
    }
    const id = Number(val);
    setRightTarget(id);
    const detail = await api.getHistoryDetail(id);
    setRightContent(detail.content);
  };

  const handleRevert = async () => {
    if (!leftId) return;
    const ok = await confirmDialog({
      title: 'Revert File to Snapshot?',
      message: `Replace the current file with snapshot #${leftId}? (A revert snapshot will also be recorded so you can undo.)`,
      confirmLabel: 'Revert File',
    });
    if (!ok) return;

    const reverted = await api.revertSqlFile(activeProjectId, historyFileId, leftId);
    useWorkspaceStore.setState((s) => {
      const nextTabs = s.tabs.map((t) =>
        t.fileId === historyFileId
          ? { ...t, content: reverted.content, savedContent: reverted.content, isDirty: false }
          : t
      );
      return {
        tabs: nextTabs,
        tabsByProject: s.activeProjectId
          ? { ...s.tabsByProject, [s.activeProjectId]: nextTabs }
          : s.tabsByProject,
      };
    });
    setStatusMessage(`Reverted SQL file to snapshot #${leftId}`);
    openHistoryModal(null);
  };

  const handleRestoreAsNewTab = () => {
    if (!leftId) return;
    openScratchTab({
      title: `${openTabForFile?.title ?? 'History'} (#${leftId})`,
      content: leftContent,
      connectionId: openTabForFile?.connectionId ?? null,
      database: openTabForFile?.database ?? null,
    });
    setStatusMessage(`Opened snapshot #${leftId} in a new scratch tab`);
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
    await api.createCheckpoint(activeProjectId, historyFileId, currentContent, res.label.trim());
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
    const res = await api.pruneFileHistory(activeProjectId, historyFileId, 50);
    setStatusMessage(`Pruned ${res.deletedCount} old snapshot(s); ${res.remainingCount} remaining`);
    await loadHistory();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-xs">
      <div className="flex h-[84vh] w-[90vw] max-w-6xl flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 shadow-2xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900 px-4 py-2.5">
          <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
            <History className="h-4 w-4 text-sky-400" />
            Local SQL File History &amp; Diff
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
              disabled={!leftId}
              className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
              title="Open the selected snapshot in a new scratch tab without touching this file"
            >
              <ExternalLink className="h-3.5 w-3.5 text-sky-400" />
              Open as New Tab
            </button>
            <button
              onClick={() => void handleRevert()}
              disabled={!leftId}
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
            {loading && <div className="p-2 text-zinc-500">Loading snapshots…</div>}
            {!loading && items.length === 0 && <div className="p-2 text-zinc-500">No history recorded yet.</div>}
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
              <span>Left: Snapshot {leftId ? `#${leftId}` : '—'}</span>
              <div className="flex items-center gap-2">
                <span>Right (Compare against):</span>
                <select
                  className="rounded border border-zinc-700 bg-zinc-950 px-2 py-0.5 text-[11px] text-zinc-200 outline-none focus:border-sky-500"
                  value={String(rightTarget)}
                  onChange={(e) => void handleSelectRight(e.target.value)}
                >
                  <option value="current">Current Editor Version</option>
                  {items.map((item) => (
                    <option key={item.id} value={String(item.id)}>
                      #{item.id} ({item.trigger}){item.label ? ` — ${item.label}` : ''}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="min-h-0 flex-1">
              <DiffEditor
                height="100%"
                language="sql"
                theme="vs-dark"
                original={leftContent}
                modified={rightContent}
                options={{
                  readOnly: true,
                  renderSideBySide: true,
                  minimap: { enabled: false },
                  fontSize: 13,
                }}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
