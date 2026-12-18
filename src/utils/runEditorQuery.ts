import type { editor } from 'monaco-editor';
import { choiceDialog, useDialogStore } from '../store/useDialogStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import {
  buildExecutableSqlFromStatements,
  findStatementAtLine,
  findStatementAtOffset,
  parseSqlStatements,
  positionToOffset,
} from './sqlStatements';

type MountedEditor = { tabId: string; editor: editor.IStandaloneCodeEditor };

function activateTarget(tabId: string, mounted?: MountedEditor | null) {
  const state = useWorkspaceStore.getState();
  if (!state.tabs.some((tab) => tab.tabId === tabId) || useDialogStore.getState().active) return;
  if (state.activeTabId !== tabId) {
    state.setActiveTab(tabId);
    return null;
  }
  return mounted?.tabId === tabId ? mounted.editor : null;
}

export async function runTabQuery(tabId: string, mounted?: MountedEditor | null) {
  const instance = activateTarget(tabId, mounted);
  if (instance !== undefined) await runEditorQuery(instance, tabId);
}

export async function explainTabStatement(tabId: string, mounted?: MountedEditor | null) {
  const instance = activateTarget(tabId, mounted);
  const state = useWorkspaceStore.getState();
  const tab = state.tabs.find((t) => t.tabId === tabId);
  const conn = state.projects.find((p) => p.id === state.activeProjectId)
    ?.connections.find((c) => c.id === tab?.connectionId);
  if (instance === undefined || state.activeTabId !== tabId || !tab || !conn || tab.isExecuting) return;
  const model = instance?.getModel();
  const selection = instance?.getSelection();
  const selectedSql = selection && !selection.isEmpty() ? model?.getValueInRange(selection) : undefined;
  const statements = parseSqlStatements(model?.getValue() ?? tab.content, conn.kind);
  const indices = (tab.selectedStatementIndices ?? []).filter((i) => statements[i]);
  const position = instance?.getPosition();
  const cursor = position && model ? findStatementAtOffset(statements, model.getOffsetAt(position)) : statements[0];
  const chosen = selectedSql?.trim() ? parseSqlStatements(selectedSql, conn.kind)
    : indices.length ? indices.map((i) => statements[i])
    : statements.length === 1 ? statements : cursor ? [cursor] : [];
  if (chosen.length !== 1) {
    state.setStatusMessage('Choose one SQL statement to explain.');
    return;
  }
  await state.explainActiveStatement(chosen[0].sql);
}

export async function runEditorQuery(
  editorInstance: editor.IStandaloneCodeEditor | null,
  tabId: string,
) {
  const state = useWorkspaceStore.getState();
  const tab = state.tabs.find((item) => item.tabId === tabId);
  const model = editorInstance?.getModel();
  if (state.activeTabId !== tabId || !tab || tab.isExecuting || (editorInstance && !model) || useDialogStore.getState().active) return;

  const sql = model?.getValue() ?? tab.content;
  if (!sql.trim()) return;
  if (!tab.connectionId) {
    state.setStatusMessage('Select a connection first.');
    return;
  }

  const project = state.projects.find((p) => p.id === state.activeProjectId);
  const conn = project?.connections.find((c) => c.id === tab.connectionId) ?? null;
  const kind = conn?.kind ?? null;

  const statements = parseSqlStatements(sql, kind);
  if (statements.length === 0) {
    state.setStatusMessage('No SQL statement to run.');
    return;
  }

  // 1. If the user selected specific statements in the gutter, run those directly in order
  const selectedIndices = (tab.selectedStatementIndices ?? [])
    .filter((idx) => idx >= 0 && idx < statements.length)
    .sort((a, b) => a - b);

  if (selectedIndices.length > 0) {
    const selectedStatements = selectedIndices.map((idx) => statements[idx]);
    const selectedSql = buildExecutableSqlFromStatements(selectedStatements, kind);
    await state.runActiveQuery(selectedSql);
    return;
  }

  // 2. Single statement in editor -> run immediately
  if (statements.length === 1) {
    await state.runActiveQuery(statements[0].sql);
    return;
  }

  // 3. Multiple statements with none checked in the gutter -> prompt Current Statement vs All Statements
  const position = editorInstance?.getPosition();
  let currentStmt = null;
  if (position && model) {
    const offset =
      typeof model.getOffsetAt === 'function'
        ? model.getOffsetAt(position)
        : positionToOffset(sql, position.lineNumber, position.column ?? 1);
    currentStmt = findStatementAtOffset(statements, offset);
  } else {
    currentStmt = findStatementAtLine(statements, 1);
  }

  const lineSpanLabel = currentStmt
    ? currentStmt.startLine === currentStmt.endLine
      ? `line ${currentStmt.startLine}`
      : `lines ${currentStmt.startLine}–${currentStmt.endLine}`
    : '';

  const decision = await choiceDialog<'current' | 'all'>({
    title: 'Run SQL Statements',
    message: currentStmt
      ? `Statement ${currentStmt.index + 1} of ${statements.length} (${lineSpanLabel}):\n${currentStmt.firstLinePreview}\n\nTip: Click the left gutter to select or unselect statements to run directly.`
      : `Cursor is on a blank or comment line (${statements.length} statements in editor).\n\nTip: Click the left gutter to select specific statements to run.`,
    choices: currentStmt
      ? [
          { value: 'all', label: `Run All Statements (${statements.length})`, variant: 'secondary' },
          { value: 'current', label: 'Run Current Statement', variant: 'primary' },
        ]
      : [{ value: 'all', label: `Run All Statements (${statements.length})`, variant: 'primary' }],
  });

  const current = useWorkspaceStore.getState();
  const currentTab = current.tabs.find((item) => item.tabId === tabId);
  if (
    current.activeProjectId !== state.activeProjectId ||
    current.activeTabId !== tabId ||
    editorInstance?.getModel() !== model ||
    (model && model.getValue() !== sql) ||
    !currentTab ||
    currentTab.isExecuting ||
    currentTab.connectionId !== tab.connectionId ||
    currentTab.database !== tab.database ||
    currentTab.content !== tab.content
  ) {
    return;
  }

  if (!useDialogStore.getState().active) editorInstance?.focus();
  if (!decision) return;

  if (decision === 'current' && currentStmt) {
    await current.runActiveQuery(currentStmt.sql);
  } else {
    const allSql = buildExecutableSqlFromStatements(statements, kind);
    await current.runActiveQuery(allSql);
  }
}
