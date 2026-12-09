import { useColorMode } from '../utils/appearance';
import { DiffEditor } from '@monaco-editor/react';
import { Check, GitCompare, X } from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

export function AiDiffModal() {
  const editorTheme = useColorMode() === 'dark' ? 'vs-dark' : 'light';
  const { pendingAiDiff, closeAiDiffModal, applyAiSqlToTab } = useWorkspaceStore();

  if (!pendingAiDiff) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-xs"
      onClick={closeAiDiffModal}
    >
      <div
        className="flex h-[80vh] w-[86vw] max-w-6xl flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900 px-4 py-2.5">
          <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
            <GitCompare className="h-4 w-4 text-sky-400" />
            Compare AI Suggestion — {pendingAiDiff.title}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() =>
                void applyAiSqlToTab(pendingAiDiff.projectId, pendingAiDiff.tabId, pendingAiDiff.proposedSql)
              }
              className="flex items-center gap-1.5 rounded bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-500"
            >
              <Check className="h-3.5 w-3.5" />
              Apply Changes{pendingAiDiff.fileId ? ' (Auto-Checkpoint First)' : ''}
            </button>
            <button
              onClick={closeAiDiffModal}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="flex justify-between border-b border-zinc-800 bg-zinc-900/40 px-4 py-1 text-[11px] text-zinc-400">
          <span>Current Editor SQL</span>
          <span>AI Proposed SQL</span>
        </div>

        <div className="min-h-0 flex-1">
          <DiffEditor
            height="100%"
            language="sql"
            theme={editorTheme}
            original={pendingAiDiff.originalSql}
            modified={pendingAiDiff.proposedSql}
            options={{
              contextmenu: false,
              readOnly: true,
              renderSideBySide: true,
              minimap: { enabled: false },
              fontSize: 13,
            }}
          />
        </div>
      </div>
    </div>
  );
}
