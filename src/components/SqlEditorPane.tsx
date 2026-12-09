import Editor from '@monaco-editor/react';
import { AlignLeft, BookmarkPlus, FolderPlus, History, Play, Save, Search, Square } from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { getVisibleDatabases, isMultiDatabaseKind } from '../utils/databaseVisibility';
import { ensureSqlAutocompleteRegistered } from '../utils/sqlCompletionProvider';
import { EditorTabs } from './EditorTabs';
import { FlatSelect } from './FlatSelect';

interface SqlEditorPaneProps {
  height: number;
  fillHeight?: boolean;
}

export function SqlEditorPane({ height, fillHeight = false }: SqlEditorPaneProps) {
  const {
    projects,
    activeProjectId,
    tabs,
    activeTabId,
    databasesByConn,
    editorFontSize,
    editorWordWrap,
    editorMinimap,
    setActiveTabContent,
    setActiveTabConnection,
    setActiveTabDatabase,
    formatActiveSql,
    saveActiveTab,
    runActiveQuery,
    cancelActiveQuery,
    openHistoryModal,
    createManualCheckpoint,
    setShowCommandPalette,
    setShowProjectModal,
    openScratchTab,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;
  const activeConn = activeProject?.connections.find((c) => c.id === activeTab?.connectionId) ?? null;
  const availableDbs = activeConn
    ? getVisibleDatabases(activeConn, databasesByConn[activeConn.id], activeTab?.database)
    : [];
  const showDbPicker = activeConn && isMultiDatabaseKind(activeConn.kind) && availableDbs.length > 0;

  return (
    <div style={fillHeight ? undefined : { height }} className={`flex min-h-36 flex-col ${fillHeight ? 'min-h-0 flex-1' : 'shrink-0'}`}>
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

          <button
            onClick={() => formatActiveSql()}
            disabled={!activeTab || !activeTab.content.trim()}
            className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800/70 px-2 py-1 text-zinc-300 hover:bg-zinc-700 hover:text-zinc-100 disabled:opacity-40"
            title="Format SQL (Shift+Alt+F)"
          >
            <AlignLeft className="h-3.5 w-3.5 text-sky-400" />
            Format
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
          <FlatSelect
            size="sm"
            className="w-48"
            buttonClassName="bg-zinc-950"
            value={activeTab?.connectionId ?? ''}
            onChange={(val) => setActiveTabConnection(val || null)}
            disabled={!activeTab}
            ariaLabel="Active connection"
            options={[
              { value: '', label: 'No connection' },
              ...(activeProject?.connections.map((c) => ({
                value: c.id,
                label: `${c.name} (${c.kind})`,
              })) ?? []),
            ]}
          />

          {showDbPicker && (
            <FlatSelect
              size="sm"
              className="w-36"
              buttonClassName="bg-zinc-950 text-sky-300"
              value={activeTab?.database ?? activeConn.database ?? ''}
              onChange={(val) => setActiveTabDatabase(val || null)}
              title="Target database on this server"
              ariaLabel="Target database"
              options={availableDbs.map((db) => ({ value: db, label: db }))}
            />
          )}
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
              editor.addAction({
                id: 'dbexplorer.formatSql',
                label: 'Format SQL',
                keybindings: [monaco.KeyMod.Alt | monaco.KeyMod.Shift | monaco.KeyCode.KeyF],
                contextMenuGroupId: '1_modification',
                run: () => {
                  useWorkspaceStore.getState().formatActiveSql();
                },
              });
            }}
            options={{
              minimap: { enabled: editorMinimap },
              fontSize: editorFontSize,
              wordWrap: editorWordWrap ? 'on' : 'off',
              lineNumbersMinChars: 3,
              scrollBeyondLastLine: false,
              automaticLayout: true,
              padding: { top: 8, bottom: 8 },
            }}
          />
        ) : !activeProject ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 text-xs text-zinc-400">
            <div>No project open. Create or open a project to manage SQL files and connections.</div>
            <button
              type="button"
              onClick={() => setShowProjectModal(true)}
              className="flex items-center gap-1.5 rounded bg-sky-600 px-3.5 py-1.5 font-medium text-white hover:bg-sky-500"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              Create / Open Project
            </button>
          </div>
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
