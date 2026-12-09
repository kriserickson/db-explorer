import { FileCode2, FileText, Plus, Terminal, X } from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

export function EditorTabs() {
  const { tabs, activeTabId, setActiveTab, closeTab, openScratchTab } = useWorkspaceStore();

  return (
    <div className="flex h-8 shrink-0 items-center overflow-x-auto border-b border-zinc-800 bg-zinc-950 text-xs select-none">
      {tabs.map((tab) => {
        const isActive = tab.tabId === activeTabId;
        return (
          <div
            key={tab.tabId}
            onClick={() => setActiveTab(tab.tabId)}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                closeTab(tab.tabId);
              }
            }}
            className={`group flex h-full max-w-52 shrink-0 cursor-pointer items-center gap-1.5 border-r border-zinc-800/80 px-2.5 transition-colors ${
              isActive
                ? 'border-t-2 border-t-sky-500 bg-zinc-900 text-zinc-100'
                : 'bg-zinc-950 text-zinc-400 hover:bg-zinc-900/60 hover:text-zinc-200'
            }`}
            title={
              tab.relativePath ??
              (tab.externalPath ? `External file: ${tab.externalPath}` : 'Scratch SQL Console (Ctrl+S to save as project file)')
            }
          >
            {tab.fileId ? (
              <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-400" />
            ) : tab.externalPath ? (
              <FileText className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            ) : (
              <Terminal className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            )}
            <span className="truncate">{tab.title}</span>
            {tab.sessionStatus?.inTransaction && (
              <span
                className={`shrink-0 rounded px-1 py-0.25 text-[9px] font-semibold uppercase ${
                  tab.sessionStatus.transactionAborted
                    ? 'bg-red-500/20 text-red-300'
                    : 'bg-amber-500/20 text-amber-300'
                }`}
                title={
                  tab.sessionStatus.transactionAborted
                    ? 'Aborted transaction (ROLLBACK required)'
                    : 'Active uncommitted transaction'
                }
              >
                TX
              </span>
            )}
            {tab.isDirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" title="Unsaved changes" />}
            <button
              onClick={(e) => {
                e.stopPropagation();
                closeTab(tab.tabId);
              }}
              className="ml-0.5 rounded p-0.5 text-zinc-500 opacity-60 hover:bg-zinc-700 hover:text-zinc-100 group-hover:opacity-100"
              title="Close tab (Ctrl+W)"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );
      })}

      <button
        onClick={() => openScratchTab()}
        className="flex h-full items-center gap-1 px-2.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100"
        title="New scratch SQL console"
      >
        <Plus className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
