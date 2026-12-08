import Editor from '@monaco-editor/react';
import { History, Play, Save, Sparkles } from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

export function SqlEditorPane() {
  const {
    projects,
    activeProjectId,
    activeFile,
    activeConnectionId,
    editorContent,
    isDirty,
    isExecuting,
    showAiPanel,
    setEditorContent,
    setActiveConnectionId,
    saveActiveFile,
    runActiveQuery,
    openHistoryModal,
    setShowAiPanel,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId);

  return (
    <div className="flex h-[46%] min-h-48 flex-col border-b border-zinc-800">
      {/* Editor Toolbar */}
      <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/80 px-3 py-1.5 text-xs">
        <div className="flex items-center gap-2">
          <button
            onClick={() => void runActiveQuery()}
            disabled={isExecuting || !activeConnectionId}
            className="flex items-center gap-1.5 rounded bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            title="Run SQL (Ctrl+Enter)"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            {isExecuting ? 'Running…' : 'Run'}
          </button>

          <button
            onClick={() => void saveActiveFile('save')}
            disabled={!activeFile}
            className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
            title="Save file & record history snapshot (Ctrl+S)"
          >
            <Save className="h-3.5 w-3.5" />
            Save{isDirty ? ' *' : ''}
          </button>

          {activeFile && (
            <button
              onClick={() => openHistoryModal(activeFile.id)}
              className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800/70 px-2 py-1 text-zinc-300 hover:bg-zinc-700"
              title="Inspect file revision history & diffs"
            >
              <History className="h-3.5 w-3.5 text-sky-400" />
              History
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {activeFile && (
            <span className="hidden text-zinc-400 md:inline">
              {activeFile.displayName} <span className="text-zinc-600">({activeFile.relativePath})</span>
            </span>
          )}

          <select
            className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200 outline-none focus:border-sky-500"
            value={activeConnectionId ?? ''}
            onChange={(e) => setActiveConnectionId(e.target.value || null)}
          >
            <option value="">No connection</option>
            {activeProject?.connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.kind})
              </option>
            ))}
          </select>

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
        <Editor
          height="100%"
          defaultLanguage="sql"
          theme="vs-dark"
          value={editorContent}
          onChange={(val) => setEditorContent(val ?? '')}
          onMount={(editor, monaco) => {
            editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
              const sel = editor.getSelection();
              const selectedText = sel && !sel.isEmpty() ? editor.getModel()?.getValueInRange(sel) : undefined;
              void useWorkspaceStore.getState().runActiveQuery(selectedText);
            });
            editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
              void useWorkspaceStore.getState().saveActiveFile('save');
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
      </div>
    </div>
  );
}
