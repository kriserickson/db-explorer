import Editor, { type OnMount } from '@monaco-editor/react';
import {
  AlignLeft,
  BookmarkPlus,
  Check,
  FolderPlus,
  History,
  ListTree,
  Layers,
  Play,
  RotateCcw,
  Save,
  Search,
  Square,
  Undo2,
  X,
} from 'lucide-react';
import type * as monacoNs from 'monaco-editor';
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { useColorMode } from '../utils/appearance';
import { formatKeybinding } from '../utils/keybindings';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { getVisibleDatabases, isMultiDatabaseKind } from '../utils/databaseVisibility';
import { runEditorQuery } from '../utils/runEditorQuery';
import { ensureSqlAutocompleteRegistered } from '../utils/sqlCompletionProvider';
import {
  ensureSqlDialectsRegistered,
  getDialectDisplayName,
  getMonacoLanguageForKind,
} from '../utils/sqlDialectLanguages';
import {
  findStatementAtLine,
  findStatementAtOffset,
  parseSqlStatements,
  type SqlStatement,
} from '../utils/sqlStatements';
import { EditorTabs } from './EditorTabs';
import { ConnectionMarkers } from './ConnectionMarkers';
import { FlatSelect } from './FlatSelect';

interface SqlEditorPaneProps {
  height: number;
  fillHeight?: boolean;
  ref?: Ref<SqlEditorPaneHandle>;
}

export type EditorEditAction = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll';

export interface SqlEditorPaneHandle {
  runQuery: () => void;
  triggerEditAction: (action: EditorEditAction) => boolean;
}

export function SqlEditorPane({ height, fillHeight = false, ref }: SqlEditorPaneProps) {
  const editorTheme = useColorMode() === 'dark' ? 'vs-dark' : 'light';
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
    cancelActiveQuery,
    executeTabTransactionAction,
    resetActiveTabSession,
    toggleTabStatementSelection,
    setTabSelectedStatements,
    clearTabSelectedStatements,
    openHistoryModal,
    createManualCheckpoint,
    setShowCommandPalette,
    setShowProjectModal,
    openScratchTab,
    explainActiveStatement,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;
  const activeConn = activeProject?.connections.find((c) => c.id === activeTab?.connectionId) ?? null;
  const availableDbs = activeConn
    ? getVisibleDatabases(activeConn, databasesByConn[activeConn.id], activeTab?.database)
    : [];
  const showDbPicker = activeConn && isMultiDatabaseKind(activeConn.kind) && availableDbs.length > 0;

  const dialectKind = activeConn?.kind ?? null;
  const monacoLanguage = getMonacoLanguageForKind(dialectKind);
  const sessionStatus = activeTab?.sessionStatus ?? null;

  const statements = useMemo(
    () => parseSqlStatements(activeTab?.content ?? '', dialectKind),
    [activeTab?.content, dialectKind]
  );

  const validSelectedIndices = useMemo(() => {
    const raw = activeTab?.selectedStatementIndices ?? [];
    if (raw.length === 0 || statements.length === 0) return [];
    return raw.filter((idx) => idx >= 0 && idx < statements.length);
  }, [activeTab?.selectedStatementIndices, statements.length]);

  const selectedSet = useMemo(() => new Set(validSelectedIndices), [validSelectedIndices]);

  // Prune out-of-range selected statement indices when statements are deleted
  useEffect(() => {
    if (!activeTab) return;
    const raw = activeTab.selectedStatementIndices ?? [];
    if (raw.length !== validSelectedIndices.length) {
      setTabSelectedStatements(activeTab.tabId, validSelectedIndices);
    }
  }, [activeTab, validSelectedIndices, setTabSelectedStatements]);

  const [cursorOffset, setCursorOffset] = useState(0);
  const [editorMountSeq, setEditorMountSeq] = useState(0);
  const mountedEditor = useRef<{
    editor: Parameters<OnMount>[0];
    monaco: Parameters<OnMount>[1];
    tabId: string;
    decorations: monacoNs.editor.IEditorDecorationsCollection;
  } | null>(null);
  const statementsRef = useRef<SqlStatement[]>(statements);
  statementsRef.current = statements;
  const lastClickedStmtRef = useRef<number | null>(null);

  useEffect(() => {
    lastClickedStmtRef.current = null;
    setCursorOffset(0);
  }, [activeTab?.tabId]);

  const keybindings = useWorkspaceStore((s) => s.keybindings);
  const runShortcut = formatKeybinding(keybindings['query-run']);
  const saveShortcut = formatKeybinding(keybindings['file-save']);
  const formatShortcut = formatKeybinding(keybindings['query-format']);
  const quickOpenShortcut = formatKeybinding(keybindings['view-command-palette']);

  const runQuery = useCallback(() => {
    const mounted = mountedEditor.current;
    if (mounted) void runEditorQuery(mounted.editor, mounted.tabId);
  }, []);

  const triggerEditAction = useCallback((action: EditorEditAction): boolean => {
    const mounted = mountedEditor.current;
    if (!mounted || !mounted.editor.hasTextFocus()) return false;
    const editor = mounted.editor;
    if (action === 'undo') {
      editor.trigger('menu', 'undo', null);
      return true;
    }
    if (action === 'redo') {
      editor.trigger('menu', 'redo', null);
      return true;
    }
    if (action === 'selectAll') {
      const model = editor.getModel();
      if (model) {
        editor.setSelection(model.getFullModelRange());
        return true;
      }
      return false;
    }
    if (action === 'cut') {
      document.execCommand('cut');
      return true;
    }
    if (action === 'copy') {
      document.execCommand('copy');
      return true;
    }
    if (action === 'paste') {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
        void navigator.clipboard.readText().then((text) => {
          if (text) editor.trigger('menu', 'type', { text });
        }).catch(() => {
          document.execCommand('paste');
        });
      } else {
        document.execCommand('paste');
      }
      return true;
    }
    return false;
  }, []);

  useImperativeHandle(ref, () => ({ runQuery, triggerEditAction }), [runQuery, triggerEditAction]);

  const explain = () => {
    if (!activeProjectId || !activeTab || !activeConn) return;
    const mounted = mountedEditor.current;
    const selection = mounted?.tabId === activeTab.tabId ? mounted.editor.getSelection() : null;
    const selectedSql = selection && !selection.isEmpty() ? mounted?.editor.getModel()?.getValueInRange(selection) : undefined;
    const chosen = selectedSql?.trim() ? parseSqlStatements(selectedSql, activeConn.kind)
      : validSelectedIndices.length ? validSelectedIndices.map((index) => statements[index])
      : statements.length === 1 ? statements : [findStatementAtOffset(statements, cursorOffset)].filter((statement) => statement != null);
    if (chosen.length !== 1) {
      useWorkspaceStore.getState().setStatusMessage('Choose one SQL statement to explain.');
      return;
    }
    void explainActiveStatement(chosen[0].sql);
  };

  // Sync statement gutter checkboxes, multi-line span connectors, and selection highlights
  useEffect(() => {
    const mounted = mountedEditor.current;
    if (!mounted || mounted.tabId !== activeTab?.tabId) return;

    const { monaco, decorations } = mounted;
    const nextDecorations: monacoNs.editor.IModelDeltaDecoration[] = [];
    const activeStmt = findStatementAtOffset(statements, cursorOffset);

    for (const stmt of statements) {
      const isSelected = selectedSet.has(stmt.index);
      const isActive = activeStmt?.index === stmt.index && statements.length > 1;
      const lineSpan =
        stmt.startLine === stmt.endLine
          ? `line ${stmt.startLine}`
          : `lines ${stmt.startLine}–${stmt.endLine}`;

      const hoverValue = [
        `**Statement #${stmt.index + 1}** (${lineSpan})`,
        isSelected
          ? 'Selected for Run — click gutter to unselect *(Shift+click for range)*'
          : 'Click gutter to select for Run *(Shift+click for range)*',
      ].join('\n\n');

      // Start line checkbox in the glyph margin
      nextDecorations.push({
        range: new monaco.Range(stmt.startLine, 1, stmt.startLine, 1),
        options: {
          glyphMarginClassName: isSelected
            ? 'sql-stmt-gutter-check sql-stmt-gutter-selected'
            : 'sql-stmt-gutter-check sql-stmt-gutter-unselected',
          glyphMarginHoverMessage: { value: hoverValue },
        },
      });

      // Multi-line statement continuation connector in the glyph margin
      if (stmt.endLine > stmt.startLine) {
        nextDecorations.push({
          range: new monaco.Range(stmt.startLine + 1, 1, stmt.endLine, 1),
          options: {
            glyphMarginClassName: isSelected
              ? 'sql-stmt-gutter-span sql-stmt-gutter-span-selected'
              : 'sql-stmt-gutter-span sql-stmt-gutter-span-unselected',
            glyphMarginHoverMessage: { value: hoverValue },
          },
        });
      }

      // Highlight selected statement block or subtle active statement bar
      if (isSelected) {
        nextDecorations.push({
          range: new monaco.Range(stmt.startLine, 1, stmt.endLine, 1),
          options: {
            isWholeLine: true,
            className: 'sql-stmt-line-selected',
            linesDecorationsClassName: 'sql-stmt-margin-selected',
          },
        });
      } else if (isActive) {
        nextDecorations.push({
          range: new monaco.Range(stmt.startLine, 1, stmt.endLine, 1),
          options: {
            isWholeLine: true,
            linesDecorationsClassName: 'sql-stmt-margin-active',
          },
        });
      }
    }

    decorations.set(nextDecorations);
  }, [activeTab?.tabId, statements, selectedSet, cursorOffset, editorMountSeq]);

  const sessionTooltip = useMemo(() => {
    const dialect = getDialectDisplayName(dialectKind);
    const liveDb = sessionStatus?.database ?? activeTab?.database;
    const ver = sessionStatus?.serverVersion ? ` · v${sessionStatus.serverVersion}` : '';
    return `Persistent ${dialect} session active${liveDb ? ` (${liveDb})` : ''}${ver} — temp tables & session variables stay alive across runs. Click to reset session.`;
  }, [dialectKind, sessionStatus, activeTab?.database]);

  return (
    <div style={fillHeight ? undefined : { height }} className={`flex min-h-36 flex-col ${fillHeight ? 'min-h-0 flex-1' : 'shrink-0'}`}>
      <EditorTabs />

      {/* Editor Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/80 px-3 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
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
            <div className="flex items-center">
              <button
                onClick={runQuery}
                disabled={!activeTab || !activeTab.connectionId}
                className={`flex items-center gap-1.5 bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-500 disabled:opacity-50 ${
                  validSelectedIndices.length > 0 ? 'rounded-l' : 'rounded'
                }`}
                title={
                  validSelectedIndices.length > 0
                    ? `Run ${validSelectedIndices.length} gutter-selected statement(s)${runShortcut ? ` (${runShortcut})` : ''}`
                    : `Run SQL${runShortcut ? ` (${runShortcut})` : ''}`
                }
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                {validSelectedIndices.length > 0 ? `Run Selected (${validSelectedIndices.length})` : 'Run'}
              </button>
              {validSelectedIndices.length > 0 && activeTab && (
                <button
                  onClick={() => clearTabSelectedStatements(activeTab.tabId)}
                  className="flex items-center rounded-r border-l border-emerald-700 bg-emerald-700/80 px-1.5 py-1 text-emerald-100 hover:bg-emerald-600"
                  title="Clear gutter statement selection"
                  aria-label="Clear selected statements"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          <button type="button" onClick={explain} disabled={!activeConn || !statements.length || activeTab?.isExecuting}
            title="Explain the selected or current SQL statement"
            className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800/70 px-2 py-1 text-zinc-300 hover:bg-zinc-700 disabled:opacity-40">
            <ListTree className="h-3.5 w-3.5 text-sky-400" /> Explain
          </button>

          {/* Transaction & Session Controls */}
          {activeTab && activeTab.connectionId && !activeConn?.readOnly && (
            <div className="flex items-center gap-1 border-l border-zinc-800 pl-2">
              {sessionStatus?.inTransaction ? (
                <>
                  <span
                    className={`flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${
                      sessionStatus.transactionAborted
                        ? 'border border-red-500/40 bg-red-500/15 text-red-300'
                        : 'border border-amber-500/40 bg-amber-500/15 text-amber-300'
                    }`}
                    title={
                      sessionStatus.transactionAborted
                        ? 'Transaction is in an aborted state — execute ROLLBACK to continue'
                        : `Uncommitted transaction active on this tab's session${sessionStatus.transactionDepth > 1 ? ` (depth ${sessionStatus.transactionDepth})` : ''}`
                    }
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        sessionStatus.transactionAborted ? 'bg-red-400' : 'animate-pulse bg-amber-400'
                      }`}
                    />
                    {sessionStatus.transactionAborted
                      ? 'TX Aborted'
                      : sessionStatus.transactionDepth > 1
                        ? `In Tx (${sessionStatus.transactionDepth})`
                        : 'In Tx'}
                  </span>
                  <button
                    onClick={() => void executeTabTransactionAction('commit')}
                    disabled={activeTab.isExecuting || sessionStatus.transactionAborted}
                    className="flex items-center gap-1 rounded border border-emerald-600/50 bg-emerald-950/60 px-2 py-1 text-emerald-300 hover:bg-emerald-900/70 disabled:opacity-40"
                    title="Commit active transaction"
                  >
                    <Check className="h-3 w-3" />
                    Commit
                  </button>
                  <button
                    onClick={() => void executeTabTransactionAction('rollback')}
                    disabled={activeTab.isExecuting}
                    className="flex items-center gap-1 rounded border border-red-600/50 bg-red-950/60 px-2 py-1 text-red-300 hover:bg-red-900/70 disabled:opacity-40"
                    title="Roll back active transaction"
                  >
                    <Undo2 className="h-3 w-3" />
                    Rollback
                  </button>
                </>
              ) : (
                <button
                  onClick={() => void executeTabTransactionAction('begin')}
                  disabled={activeTab.isExecuting}
                  className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800/70 px-2 py-1 text-zinc-300 hover:bg-zinc-700 hover:text-zinc-100 disabled:opacity-40"
                  title="Start an explicit transaction on this tab's persistent session"
                >
                  <Layers className="h-3.5 w-3.5 text-amber-400" />
                  Begin Tx
                </button>
              )}

              {sessionStatus?.isOpen && (
                <button
                  onClick={() => void resetActiveTabSession()}
                  disabled={activeTab.isExecuting}
                  className="flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 disabled:opacity-40"
                  title={sessionTooltip}
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  <RotateCcw className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          <div className="flex items-center gap-1.5 border-l border-zinc-800 pl-2">
            <button
              onClick={() => void saveActiveTab('save')}
              disabled={!activeTab}
              className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
              title={
                activeTab?.fileId
                  ? `Save file & snapshot${saveShortcut ? ` (${saveShortcut})` : ''}`
                  : `Save scratch console to project${saveShortcut ? ` (${saveShortcut})` : ''}`
              }
            >
              <Save className="h-3.5 w-3.5" />
              Save{activeTab?.isDirty ? ' *' : ''}
            </button>

            <button
              onClick={() => formatActiveSql()}
              disabled={!activeTab || !activeTab.content.trim()}
              className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800/70 px-2 py-1 text-zinc-300 hover:bg-zinc-700 hover:text-zinc-100 disabled:opacity-40"
              title={`Format SQL${formatShortcut ? ` (${formatShortcut})` : ''}`}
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
              className="hidden items-center gap-1.5 rounded border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 xl:flex"
              title={`Quick Switcher${quickOpenShortcut ? ` (${quickOpenShortcut})` : ''}`}
            >
              <Search className="h-3 w-3" />
              <span>Quick Open</span>
              {quickOpenShortcut && <kbd className="rounded bg-zinc-800 px-1 text-[10px]">{quickOpenShortcut}</kbd>}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeConn && <ConnectionMarkers connection={activeConn} />}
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
            language={monacoLanguage}
            theme={editorTheme}
            value={activeTab.content}
            beforeMount={(monaco) => {
              ensureSqlDialectsRegistered(monaco);
            }}
            onChange={(val) => setActiveTabContent(val ?? '')}
            onMount={(editor, monaco) => {
              const tabId = activeTab.tabId;
              ensureSqlDialectsRegistered(monaco);
              ensureSqlAutocompleteRegistered(monaco);

              const decorations = editor.createDecorationsCollection();
              mountedEditor.current = { editor, monaco, tabId, decorations };
              setEditorMountSeq((n) => n + 1);

              const cursorDisposable = editor.onDidChangeCursorPosition((ev) => {
                const m = editor.getModel();
                setCursorOffset(m ? m.getOffsetAt(ev.position) : 0);
              });

              const mouseDisposable = editor.onMouseDown((ev) => {
                const targetType = ev.target.type;
                if (
                  targetType !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN &&
                  targetType !== monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS
                ) {
                  return;
                }
                const lineNumber = ev.target.position?.lineNumber;
                if (!lineNumber) return;
                const stmt = findStatementAtLine(statementsRef.current, lineNumber);
                if (!stmt) return;

                ev.event.preventDefault();
                ev.event.stopPropagation();
                toggleTabStatementSelection(
                  tabId,
                  stmt.index,
                  ev.event.shiftKey ? lastClickedStmtRef.current : null
                );
                lastClickedStmtRef.current = stmt.index;
              });

              editor.onDidDispose(() => {
                cursorDisposable.dispose();
                mouseDisposable.dispose();
                decorations.clear();
                if (mountedEditor.current?.editor === editor) mountedEditor.current = null;
              });
            }}
            options={{
              contextmenu: false,
              glyphMargin: true,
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
