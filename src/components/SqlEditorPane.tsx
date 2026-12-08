import Editor from '@monaco-editor/react';
import { BookmarkPlus, History, Play, Save, Search, Sparkles, Square } from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { ensureSqlAutocompleteRegistered } from '../utils/sqlCompletionProvider';
import { EditorTabs } from './EditorTabs';

interface SqlEditorPaneProps {
  height: number;
}

export function SqlEditorPane({ height }: SqlEditorPaneProps) {
  const {
    projects,
    activeProjectId,
    tabs,
    activeTabId,
    databasesByConn,
    showAiPanel,
    setActiveTabContent,
    setActiveTabConnection,
    setActiveTabDatabase,
    saveActiveTab,
    runActiveQuery,
    cancelActiveQuery,
    openHistoryModal,
    createManualCheckpoint,
    setShowCommandPalette,
    setShowAiPanel,
    openScratchTab,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;
  const activeConn = activeProject?.connections.find((c) => c.id === activeTab?.connectionId) ?? null;
  const availableDbs = activeConn ? (databasesByConn[activeConn.id] ?? []) : [];
  const showDbPicker =
    activeConn &&
    (activeConn.kind === 'SqlServer' || activeConn.kind === 'Postgres' || activeConn.kind === 'MySql') &&
    availableDbs.length > 0;

  return (
    <div style={{ height }} className="flex min-h-36 shrink-0 flex-col">
      <EditorTabs />

      {/* Editor Toolbar */}
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/80 px-3 py-1.5 text-xs">
        <div className="flex items-center gap-2">
          {activeTab?.isExecuting ? (
            <button
              onClick={() => void cancelActiveQuery()}
              className="flex items-center gap-1.5 rounded bg-red-600 px-2.5 py-1 font-medium text-white hover:bg-red-500"
              title="Cancel running query"
            >
              <Square className="h-3 w-3 fill-current" />
              Cancel
            </button>
          ) : (
            <button
              onClick={() => void runActiveQuery()}
              disabled={!activeTab || !activeTab.connectionId}
              className="flex items-center gap-1.5 rounded bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              title="Run SQL (Ctrl+Enter)"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Run
            </button>
          )}

          <button
            onClick={() => void saveActiveTab('save')}
            disabled={!activeTab}
            className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
            title={activeTab?.fileId ? 'Save file & snapshot (Ctrl+S)' : 'Save scratch console to project (Ctrl+S)'}
          >
            <Save className="h-3.5 w-3.5" />
            Save{activeTab?.isDirty ? ' *' : ''}
          </button>

          {activeTab?.fileId && (
            <>
              <button
                onClick={() => void createManualCheckpoint(activeTab.fileId)}
                className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800/70 px-2 py-1 text-zinc-300 hover:bg-zinc-700"
                title="Save a named history checkpoint"
              >
                <BookmarkPlus className="h-3.5 w-3.5 text-amber-400" />
                Checkpoint
              </button>
              <button
                onClick={() => openHistoryModal(activeTab.fileId)}
                className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800/70 px-2 py-1 text-zinc-300 hover:bg-zinc-700"
                title="Inspect file revision history & diffs"
              >
                <History className="h-3.5 w-3.5 text-sky-400" />
                History
              </button>
            </>
          )}

          <button
            onClick={() => setShowCommandPalette(true)}
            className="hidden items-center gap-1.5 rounded border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 lg:flex"
            title="Quick Switcher (Ctrl+K)"
          >
            <Search className="h-3 w-3" />
            <span>Quick Open</span>
            <kbd className="rounded bg-zinc-800 px-1 text-[10px]">Ctrl+K</kbd>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <select
            className="max-w-48 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200 outline-none focus:border-sky-500"
            value={activeTab?.connectionId ?? ''}
            onChange={(e) => setActiveTabConnection(e.target.value || null)}
            disabled={!activeTab}
          >
            <option value="">No connection</option>
            {activeProject?.connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.kind})
              </option>
            ))}
          </select>

          {showDbPicker && (
            <select
              className="max-w-36 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-sky-300 outline-none focus:border-sky-500"
              value={activeTab?.database ?? activeConn.database ?? ''}
              onChange={(e) => setActiveTabDatabase(e.target.value || null)}
              title="Target database on this server"
            >
              {availableDbs.map((db) => (
                <option key={db} value={db}>
                  {db}
                </option>
              ))}
            </select>
          )}

          <button
            onClick={() => setShowAiPanel(!showAiPanel)}
            className={`flex items-center gap-1.5 rounded px-2.5 py-1 font-medium ${
              showAiPanel
                ? 'bg-sky-600 text-white'
                : 'border border-zinc-700 bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            AI
          </button>
        </div>
      </div>

      {/* Monaco SQL Editor */}
      <div className="min-h-0 flex-1">
        {activeTab ? (
          <Editor
            key={activeTab.tabId}
            height="100%"
            defaultLanguage="sql"
            theme="vs-dark"
            value={activeTab.content}
            onChange={(val) => setActiveTabContent(val ?? '')}
            onMount={(editor, monaco) => {
              ensureSqlAutocompleteRegistered(monaco);
              editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
                const sel = editor.getSelection();
                const selectedText = sel && !sel.isEmpty() ? editor.getModel()?.getValueInRange(sel) : undefined;
                void useWorkspaceStore.getState().runActiveQuery(selectedText);
              });
              editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
                void useWorkspaceStore.getState().saveActiveTab('save');
              });
            }}
            options={{
              minimap: { enabled: false },
              fontSize: 13,
              lineNumbersMinChars: 3,
              scrollBeyondLastLine: false,
              automaticLayout: true,
              padding: { top: 8, bottom: 8 },
            }}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-zinc-500">
            <div>No open SQL tabs.</div>
            <button
              onClick={() => openScratchTab()}
              className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1 text-zinc-200 hover:bg-zinc-700"
            >
              Open Scratch Console
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
