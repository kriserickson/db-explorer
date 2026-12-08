import { useEffect, useState } from 'react';
import { DiffEditor } from '@monaco-editor/react';
import { History, RotateCcw, X } from 'lucide-react';
import { api } from '../api/client';
import type { FileHistoryItem } from '../api/types';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

export function FileHistoryModal() {
  const { activeProjectId, historyFileId, tabs, openHistoryModal, setStatusMessage } = useWorkspaceStore();

  const [items, setItems] = useState<FileHistoryItem[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [selectedContent, setSelectedContent] = useState<string>('');
  const [currentContent, setCurrentContent] = useState<string>('');
  const [loading, setLoading] = useState(false);

  const openTabForFile = tabs.find((t) => t.fileId === historyFileId) ?? null;

  useEffect(() => {
    if (!activeProjectId || !historyFileId) return;
    let cancelled = false;

    const load = async () => {
      setLoading(true);
      try {
        const [history, fileRes] = await Promise.all([
          api.listFileHistory(activeProjectId, historyFileId),
          openTabForFile
            ? Promise.resolve({ content: openTabForFile.content })
            : api.getSqlFile(activeProjectId, historyFileId),
        ]);
        if (cancelled) return;
        setItems(history);
        setCurrentContent(fileRes.content);
        if (history.length > 0) {
          const initial = history.length > 1 ? history[1].id : history[0].id;
          setSelectedId(initial);
          const detail = await api.getHistoryDetail(initial);
          if (!cancelled) setSelectedContent(detail.content);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, historyFileId]);

  if (!historyFileId || !activeProjectId) return null;

  const handleSelect = async (id: number) => {
    setSelectedId(id);
    const detail = await api.getHistoryDetail(id);
    setSelectedContent(detail.content);
  };

  const handleRevert = async () => {
    if (!selectedId) return;
    const reverted = await api.revertSqlFile(activeProjectId, historyFileId, selectedId);
    useWorkspaceStore.setState((s) => ({
      tabs: s.tabs.map((t) =>
        t.fileId === historyFileId
          ? { ...t, content: reverted.content, savedContent: reverted.content, isDirty: false }
          : t
      ),
    }));
    setStatusMessage(`Reverted SQL file to snapshot #${selectedId}`);
    openHistoryModal(null);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-xs">
      <div className="flex h-[82vh] w-[88vw] max-w-6xl flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900 px-4 py-2.5">
          <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
            <History className="h-4 w-4 text-sky-400" />
            Local SQL File History &amp; Diff
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void handleRevert()}
              disabled={!selectedId}
              className="flex items-center gap-1.5 rounded bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Revert to Selected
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
          <div className="w-72 shrink-0 overflow-y-auto border-r border-zinc-800 bg-zinc-900/50 p-2 text-xs">
            {loading && <div className="p-2 text-zinc-500">Loading snapshots…</div>}
            {!loading && items.length === 0 && <div className="p-2 text-zinc-500">No history recorded yet.</div>}
            {items.map((item) => (
              <button
                key={item.id}
                onClick={() => void handleSelect(item.id)}
                className={`mb-1 w-full rounded border px-2.5 py-2 text-left transition ${
                  selectedId === item.id
                    ? 'border-sky-500/60 bg-sky-500/15 text-sky-200'
                    : 'border-transparent bg-zinc-900/60 text-zinc-300 hover:bg-zinc-800'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase text-zinc-300">
                    {item.trigger}
                  </span>
                  <span className="text-[10px] text-zinc-500">#{item.id}</span>
                </div>
                {item.label && <div className="mt-1 truncate font-medium">{item.label}</div>}
                <div className="mt-0.5 text-[10px] text-zinc-500">
                  {new Date(item.createdAt).toLocaleString()} · {item.sizeBytes} B
                </div>
              </button>
            ))}
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex justify-between border-b border-zinc-800 bg-zinc-900/40 px-4 py-1 text-[11px] text-zinc-400">
              <span>Selected Snapshot {selectedId ? `(#${selectedId})` : ''}</span>
              <span>Current Version</span>
            </div>
            <div className="min-h-0 flex-1">
              <DiffEditor
                height="100%"
                language="sql"
                theme="vs-dark"
                original={selectedContent}
                modified={currentContent}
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
