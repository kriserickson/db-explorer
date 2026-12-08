import { useMemo, useState } from 'react';
import { Check, Code2, Lock, Pencil, Undo2 } from 'lucide-react';
import { api } from '../api/client';
import type { GeneratedStatement, GridChangesetRequest } from '../api/types';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

export function ResultsGrid() {
  const {
    projects,
    tabs,
    activeTabId,
    stageCellEdit,
    clearPendingEdits,
    clearPendingEditsForTab,
    rerunTabQuery,
    setStatusMessage,
  } = useWorkspaceStore();

  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;
  const queryResult = activeTab?.queryResult ?? null;
  const resultTarget = activeTab?.resultTarget ?? null;
  const pendingEdits = activeTab?.pendingEdits ?? {};

  const [editingCell, setEditingCell] = useState<{ row: number; col: string; draft: string } | null>(null);
  const [previewStatements, setPreviewStatements] = useState<GeneratedStatement[] | null>(null);
  const [applying, setApplying] = useState(false);

  const editCount = Object.keys(pendingEdits).length;
  const editableColSet = useMemo(
    () => new Set(queryResult?.editability.editableColumns ?? []),
    [queryResult]
  );

  // Bind changesets strictly to the exact connection & database that produced the displayed rows
  const buildChangeset = (): GridChangesetRequest | null => {
    if (!queryResult || !resultTarget || !queryResult.editability.editable) {
      return null;
    }

    const colIndexByName = new Map(queryResult.columns.map((c) => [c.name, c.ordinal]));
    const updatesByRow = new Map<number, Record<string, unknown>>();

    for (const edit of Object.values(pendingEdits)) {
      const bucket = updatesByRow.get(edit.rowIndex) ?? {};
      bucket[edit.columnName] = edit.newValue;
      updatesByRow.set(edit.rowIndex, bucket);
    }

    const updates = Array.from(updatesByRow.entries()).map(([rowIdx, changedValues]) => {
      const row = queryResult.rows[rowIdx];
      const keyValues: Record<string, unknown> = {};
      for (const keyCol of queryResult.editability.keyColumns) {
        const idx = colIndexByName.get(keyCol);
        if (idx !== undefined) keyValues[keyCol] = row[idx];
      }
      return { keyValues, changedValues };
    });

    return {
      projectId: resultTarget.projectId,
      connectionId: resultTarget.connectionId,
      targetSchema: queryResult.editability.targetSchema,
      targetTable: queryResult.editability.targetTable!,
      keyColumns: queryResult.editability.keyColumns,
      updates,
      inserts: [],
      deletes: [],
      database: resultTarget.database,
    };
  };

  const handlePreview = async () => {
    const cs = buildChangeset();
    if (!cs) return;
    const res = await api.previewGridChanges(cs);
    setPreviewStatements(res.statements);
  };

  const handleApply = async () => {
    const cs = buildChangeset();
    if (!cs || !activeTab || !resultTarget) return;

    // Capture originating tab & target before awaiting so switching tabs mid-apply never affects another tab
    const originTabId = activeTab.tabId;
    const originTarget = { ...resultTarget };

    setApplying(true);
    try {
      const res = await api.applyGridChanges(cs);
      if (res.error) {
        setStatusMessage(`Grid apply failed: ${res.error}`);
      } else {
        setPreviewStatements(null);
        clearPendingEditsForTab(originTarget.projectId, originTabId, originTarget.queryId);
        setStatusMessage(`Committed ${res.affectedRows} row change(s) in transaction.`);
        await rerunTabQuery(originTarget.projectId, originTabId, originTarget);
      }
    } finally {
      setApplying(false);
    }
  };

  if (!queryResult) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-zinc-500">
        Press <kbd className="mx-1 rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">Ctrl+Enter</kbd> or click Run to execute SQL.
      </div>
    );
  }

  if (queryResult.error) {
    return (
      <div className="flex-1 overflow-auto p-4 font-mono text-xs text-red-400">
        <div className="mb-1 font-semibold text-red-300">Query Error</div>
        <pre className="whitespace-pre-wrap rounded border border-red-900/60 bg-red-950/30 p-3">{queryResult.error}</pre>
      </div>
    );
  }

  const { editability } = queryResult;
  const targetDiffersFromDropdown =
    resultTarget &&
    activeTab &&
    (resultTarget.connectionId !== activeTab.connectionId || resultTarget.database !== activeTab.database);

  const boundConnName = resultTarget
    ? projects
        .find((p) => p.id === resultTarget.projectId)
        ?.connections.find((c) => c.id === resultTarget.connectionId)?.name
    : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-zinc-300">
            {queryResult.rows.length} rows {queryResult.truncated ? '(truncated)' : ''} · {queryResult.durationMs} ms
          </span>
          {editability.editable ? (
            <span className="flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">
              <Pencil className="h-3 w-3" />
              Editable ({editability.targetTable} · PK: {editability.keyColumns.join(', ')}) — double-click any cell
            </span>
          ) : (
            <span className="flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">
              <Lock className="h-3 w-3" />
              {editability.reason ?? 'Read-only result set'}
            </span>
          )}
          {targetDiffersFromDropdown && resultTarget && (
            <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300">
              Bound to: {boundConnName ?? resultTarget.connectionId}
              {resultTarget.database ? ` / ${resultTarget.database}` : ''}
            </span>
          )}
        </div>

        {editCount > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-amber-300">{editCount} pending edit(s)</span>
            <button
              onClick={() => void handlePreview()}
              className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-zinc-200 hover:bg-zinc-700"
            >
              <Code2 className="h-3 w-3" /> Preview SQL
            </button>
            <button
              onClick={() => void handleApply()}
              disabled={applying}
              className="flex items-center gap-1 rounded bg-amber-600 px-2.5 py-0.5 font-medium text-white hover:bg-amber-500 disabled:opacity-50"
            >
              <Check className="h-3 w-3" /> {applying ? 'Applying…' : 'Apply'}
            </button>
            <button
              onClick={() => {
                clearPendingEdits();
                setPreviewStatements(null);
              }}
              className="flex items-center gap-1 rounded border border-zinc-700 px-2 py-0.5 text-zinc-400 hover:text-zinc-200"
            >
              <Undo2 className="h-3 w-3" /> Discard
            </button>
          </div>
        )}
      </div>

      {previewStatements && (
        <div className="border-b border-amber-800/50 bg-amber-950/20 px-3 py-2 font-mono text-[11px] text-amber-200">
          <div className="mb-1 flex items-center justify-between text-amber-300">
            <span>Generated Transaction Preview</span>
            <button onClick={() => setPreviewStatements(null)} className="text-zinc-400 hover:text-zinc-100">
              Close
            </button>
          </div>
          {previewStatements.map((s, idx) => (
            <div key={idx} className="mb-1">
              <div>{s.sql}</div>
              <div className="text-zinc-400">-- params: {JSON.stringify(s.parameters)}</div>
            </div>
          ))}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-left font-mono text-xs">
          <thead className="sticky top-0 z-10 bg-zinc-900 text-zinc-300">
            <tr>
              <th className="w-10 border-b border-r border-zinc-800 px-2 py-1.5 text-right text-[10px] text-zinc-500">
                #
              </th>
              {queryResult.columns.map((col) => {
                const canEdit = editability.editable && editableColSet.has(col.name);
                return (
                  <th key={col.ordinal} className="border-b border-r border-zinc-800 px-2.5 py-1.5 font-medium">
                    <div className="flex items-center gap-1">
                      <span>{col.name}</span>
                      {!canEdit && <Lock className="h-2.5 w-2.5 text-zinc-600" />}
                    </div>
                    <div className="text-[10px] font-normal text-zinc-500">{col.dataTypeName}</div>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {queryResult.rows.map((row, rowIdx) => (
              <tr key={rowIdx} className="border-b border-zinc-900 hover:bg-zinc-900/60">
                <td className="border-r border-zinc-800/80 px-2 py-1 text-right text-[10px] text-zinc-600">
                  {rowIdx + 1}
                </td>
                {queryResult.columns.map((col) => {
                  const key = `${rowIdx}::${col.name}`;
                  const staged = pendingEdits[key];
                  const rawVal = staged ? staged.newValue : row[col.ordinal];
                  const isEditing = editingCell?.row === rowIdx && editingCell?.col === col.name;
                  const canEdit = editability.editable && editableColSet.has(col.name);

                  return (
                    <td
                      key={col.ordinal}
                      onDoubleClick={() => {
                        if (!canEdit) return;
                        setEditingCell({
                          row: rowIdx,
                          col: col.name,
                          draft: rawVal === null || rawVal === undefined ? '' : String(rawVal),
                        });
                      }}
                      className={`max-w-xs truncate border-r border-zinc-800/60 px-2.5 py-1 ${
                        staged ? 'bg-amber-500/20 text-amber-200' : ''
                      } ${canEdit ? 'cursor-text' : 'text-zinc-400'}`}
                    >
                      {isEditing ? (
                        <input
                          autoFocus
                          className="w-full rounded bg-zinc-950 px-1 py-0.5 text-xs text-zinc-100 ring-1 ring-sky-500 outline-none"
                          value={editingCell.draft}
                          onChange={(e) => setEditingCell({ ...editingCell, draft: e.target.value })}
                          onBlur={() => {
                            stageCellEdit(
                              rowIdx,
                              col.name,
                              row[col.ordinal],
                              editingCell.draft === '' && col.allowDbNull ? null : editingCell.draft
                            );
                            setEditingCell(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              stageCellEdit(
                                rowIdx,
                                col.name,
                                row[col.ordinal],
                                editingCell.draft === '' && col.allowDbNull ? null : editingCell.draft
                              );
                              setEditingCell(null);
                            } else if (e.key === 'Escape') {
                              setEditingCell(null);
                            }
                          }}
                        />
                      ) : rawVal === null || rawVal === undefined ? (
                        <span className="italic text-zinc-600">NULL</span>
                      ) : (
                        String(rawVal)
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
