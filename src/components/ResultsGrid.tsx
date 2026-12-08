import { useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Clock,
  Code2,
  Copy,
  Download,
  Lock,
  Maximize2,
  Pencil,
  Plus,
  Search,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type { GeneratedStatement, GridChangesetRequest, QueryResultSet } from '../api/types';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { downloadTextFile, formatAsCsv, formatAsJson, formatAsSqlInserts } from '../utils/gridExport';
import { QueryHistoryPanel } from './QueryHistoryPanel';

interface PopoverEditorState {
  mode: 'update' | 'insert';
  rowIndex?: number;
  insertId?: string;
  colName: string;
  allowNull: boolean;
  originalValue?: unknown;
  draft: string;
  isNull: boolean;
}

export function ResultsGrid() {
  const {
    projects,
    tabs,
    activeTabId,
    queryRuns,
    setActiveResultSetIndex,
    stageCellEdit,
    addPendingInsertRow,
    updatePendingInsertCell,
    removePendingInsertRow,
    togglePendingDeleteRow,
    clearPendingEdits,
    clearPendingEditsForTab,
    rerunTabQuery,
    setStatusMessage,
  } = useWorkspaceStore();

  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;
  const queryResult = activeTab?.queryResult ?? null;
  const resultTarget = activeTab?.resultTarget ?? null;
  const pendingEdits = activeTab?.pendingEdits ?? {};
  const pendingInserts = activeTab?.pendingInserts ?? [];
  const pendingDeletes = activeTab?.pendingDeletes ?? [];
  const activeResultSetIndex = activeTab?.activeResultSetIndex ?? 0;

  const [bottomView, setBottomView] = useState<'results' | 'history'>('results');
  const [editingCell, setEditingCell] = useState<{ row: number; col: string; draft: string } | null>(null);
  const [popoverEditor, setPopoverEditor] = useState<PopoverEditorState | null>(null);
  const [previewStatements, setPreviewStatements] = useState<GeneratedStatement[] | null>(null);
  const [applying, setApplying] = useState(false);
  const [gridFilter, setGridFilter] = useState('');
  const [sortState, setSortState] = useState<{ colOrdinal: number; dir: 'asc' | 'desc' } | null>(null);
  const [showExportMenu, setShowExportMenu] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const resultSets: QueryResultSet[] = useMemo(() => {
    if (!queryResult) return [];
    if (queryResult.resultSets && queryResult.resultSets.length > 0) return queryResult.resultSets;
    return [
      {
        index: 0,
        label: 'Result 1',
        columns: queryResult.columns,
        rows: queryResult.rows,
        rowsAffected: queryResult.rowsAffected,
        truncated: queryResult.truncated,
        editability: queryResult.editability,
      },
    ];
  }, [queryResult]);

  const currentSet = resultSets[activeResultSetIndex] ?? resultSets[0] ?? null;

  const editableColSet = useMemo(
    () => new Set(currentSet?.editability.editableColumns ?? []),
    [currentSet]
  );

  const displayedRows = useMemo(() => {
    if (!currentSet) return [];
    const q = gridFilter.trim().toLowerCase();
    let indexed = currentSet.rows.map((row, originalIndex) => ({ row, originalIndex }));

    if (q) {
      indexed = indexed.filter(({ row }) =>
        row.some((cell) => cell !== null && cell !== undefined && String(cell).toLowerCase().includes(q))
      );
    }

    if (sortState) {
      const { colOrdinal, dir } = sortState;
      const mult = dir === 'asc' ? 1 : -1;
      indexed = [...indexed].sort((a, b) => {
        const av = a.row[colOrdinal];
        const bv = b.row[colOrdinal];
        if (av === bv) return 0;
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * mult;
        return String(av).localeCompare(String(bv), undefined, { numeric: true }) * mult;
      });
    }

    return indexed;
  }, [currentSet, gridFilter, sortState]);

  const rowVirtualizer = useVirtualizer({
    count: displayedRows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 28,
    overscan: 20,
  });

  const totalPendingCount =
    Object.keys(pendingEdits).length + pendingInserts.length + pendingDeletes.length;

  // Bind grid changesets strictly to the connection & database that produced the displayed rows
  const buildChangeset = (): GridChangesetRequest | null => {
    if (!currentSet || !resultTarget || !currentSet.editability.editable) {
      return null;
    }

    const colIndexByName = new Map(currentSet.columns.map((c) => [c.name, c.ordinal]));
    const deleteSet = new Set(pendingDeletes);
    const updatesByRow = new Map<number, Record<string, unknown>>();

    for (const edit of Object.values(pendingEdits)) {
      if (deleteSet.has(edit.rowIndex)) continue;
      const bucket = updatesByRow.get(edit.rowIndex) ?? {};
      bucket[edit.columnName] = edit.newValue;
      updatesByRow.set(edit.rowIndex, bucket);
    }

    const extractKeys = (rowIdx: number) => {
      const row = currentSet.rows[rowIdx];
      const keyValues: Record<string, unknown> = {};
      for (const keyCol of currentSet.editability.keyColumns) {
        const idx = colIndexByName.get(keyCol);
        if (idx !== undefined) keyValues[keyCol] = row[idx];
      }
      return keyValues;
    };

    const updates = Array.from(updatesByRow.entries()).map(([rowIdx, changedValues]) => ({
      keyValues: extractKeys(rowIdx),
      changedValues,
    }));

    const inserts = pendingInserts
      .map((ins) => ins.values)
      .filter((vals) => Object.keys(vals).length > 0);

    const deletes = pendingDeletes.map(extractKeys);

    return {
      projectId: resultTarget.projectId,
      connectionId: resultTarget.connectionId,
      targetSchema: currentSet.editability.targetSchema,
      targetTable: currentSet.editability.targetTable!,
      keyColumns: currentSet.editability.keyColumns,
      updates,
      inserts,
      deletes,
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

  const handleExport = async (mode: 'copy-csv' | 'copy-json' | 'copy-sql' | 'dl-csv' | 'dl-json') => {
    if (!currentSet) return;
    setShowExportMenu(false);
    const rows = displayedRows.map((d) => d.row);
    const tableName = currentSet.editability.targetTable ?? 'query_results';

    if (mode === 'copy-csv') {
      await navigator.clipboard.writeText(formatAsCsv(currentSet.columns, rows));
      setStatusMessage(`Copied ${rows.length} rows as CSV`);
    } else if (mode === 'copy-json') {
      await navigator.clipboard.writeText(formatAsJson(currentSet.columns, rows));
      setStatusMessage(`Copied ${rows.length} rows as JSON`);
    } else if (mode === 'copy-sql') {
      await navigator.clipboard.writeText(formatAsSqlInserts(tableName, currentSet.columns, rows));
      setStatusMessage(`Copied ${rows.length} SQL INSERT statements`);
    } else if (mode === 'dl-csv') {
      downloadTextFile(`${tableName}.csv`, formatAsCsv(currentSet.columns, rows), 'text/csv;charset=utf-8');
      setStatusMessage(`Downloaded ${tableName}.csv`);
    } else if (mode === 'dl-json') {
      downloadTextFile(`${tableName}.json`, formatAsJson(currentSet.columns, rows), 'application/json');
      setStatusMessage(`Downloaded ${tableName}.json`);
    }
  };

  const toggleSort = (colOrdinal: number) => {
    setSortState((prev) => {
      if (!prev || prev.colOrdinal !== colOrdinal) return { colOrdinal, dir: 'asc' };
      if (prev.dir === 'asc') return { colOrdinal, dir: 'desc' };
      return null;
    });
  };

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
      {/* Sub-tabs: Result Sets + Query History */}
      <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-950 px-2 text-xs select-none">
        <div className="flex items-center gap-0.5 overflow-x-auto">
          {resultSets.length > 0 ? (
            resultSets.map((rs) => {
              const isSelected = bottomView === 'results' && activeResultSetIndex === rs.index;
              return (
                <button
                  key={rs.index}
                  onClick={() => {
                    setBottomView('results');
                    setActiveResultSetIndex(rs.index);
                    setSortState(null);
                    setPreviewStatements(null);
                  }}
                  className={`border-b-2 px-3 py-1.5 text-[11px] font-medium transition ${
                    isSelected
                      ? 'border-sky-500 text-sky-300'
                      : 'border-transparent text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {rs.label} <span className="text-zinc-500">({rs.rows.length})</span>
                </button>
              );
            })
          ) : (
            <button
              onClick={() => setBottomView('results')}
              className={`border-b-2 px-3 py-1.5 text-[11px] font-medium ${
                bottomView === 'results' ? 'border-sky-500 text-sky-300' : 'border-transparent text-zinc-400'
              }`}
            >
              Results
            </button>
          )}

          <button
            onClick={() => setBottomView('history')}
            className={`flex items-center gap-1 border-b-2 px-3 py-1.5 text-[11px] font-medium transition ${
              bottomView === 'history'
                ? 'border-sky-500 text-sky-300'
                : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Clock className="h-3 w-3" />
            Query History <span className="text-zinc-500">({queryRuns.length})</span>
          </button>
        </div>

        {bottomView === 'results' && currentSet && !queryResult?.error && (
          <div className="relative flex items-center gap-2 py-1">
            <div className="flex w-44 items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5">
              <Search className="h-3 w-3 text-zinc-500" />
              <input
                className="w-full bg-transparent text-[11px] text-zinc-200 outline-none placeholder:text-zinc-600"
                placeholder="Filter rows…"
                value={gridFilter}
                onChange={(e) => setGridFilter(e.target.value)}
              />
            </div>

            <button
              onClick={() => setShowExportMenu((v) => !v)}
              className="flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
            >
              <Download className="h-3 w-3" />
              Export
            </button>

            {showExportMenu && (
              <div
                className="absolute top-full right-0 z-30 mt-1 w-44 rounded-md border border-zinc-700 bg-zinc-900 py-1 text-xs shadow-xl"
                onMouseLeave={() => setShowExportMenu(false)}
              >
                <button
                  onClick={() => void handleExport('copy-csv')}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
                >
                  <Copy className="h-3 w-3" /> Copy as CSV
                </button>
                <button
                  onClick={() => void handleExport('copy-json')}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
                >
                  <Copy className="h-3 w-3" /> Copy as JSON
                </button>
                <button
                  onClick={() => void handleExport('copy-sql')}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
                >
                  <Code2 className="h-3 w-3" /> Copy SQL INSERTs
                </button>
                <div className="my-1 border-t border-zinc-800" />
                <button
                  onClick={() => void handleExport('dl-csv')}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
                >
                  <Download className="h-3 w-3" /> Download .csv
                </button>
                <button
                  onClick={() => void handleExport('dl-json')}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-zinc-200 hover:bg-zinc-800"
                >
                  <Download className="h-3 w-3" /> Download .json
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {bottomView === 'history' ? (
        <QueryHistoryPanel />
      ) : !queryResult ? (
        <div className="flex flex-1 items-center justify-center text-xs text-zinc-500">
          Press <kbd className="mx-1 rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">Ctrl+Enter</kbd> or click Run to execute SQL.
        </div>
      ) : queryResult.error ? (
        <div className="flex-1 overflow-auto p-4 font-mono text-xs text-red-400">
          <div className="mb-1 font-semibold text-red-300">Query Error</div>
          <pre className="whitespace-pre-wrap rounded border border-red-900/60 bg-red-950/30 p-3">{queryResult.error}</pre>
        </div>
      ) : !currentSet ? null : (
        <>
          {/* Editability & Staged Changeset Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-xs">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-zinc-300">
                {displayedRows.length}
                {gridFilter ? ` / ${currentSet.rows.length}` : ''} rows {currentSet.truncated ? '(truncated)' : ''} ·{' '}
                {queryResult.durationMs} ms
              </span>

              {currentSet.editability.editable ? (
                <>
                  <span className="flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">
                    <Pencil className="h-3 w-3" />
                    Editable ({currentSet.editability.targetTable} · Key: {currentSet.editability.keyColumns.join(', ')})
                  </span>
                  <button
                    onClick={addPendingInsertRow}
                    className="flex items-center gap-1 rounded border border-emerald-700/60 bg-emerald-950/40 px-2 py-0.5 text-[11px] text-emerald-300 hover:bg-emerald-900/50"
                    title="Stage a new INSERT row"
                  >
                    <Plus className="h-3 w-3" />
                    Add Row
                  </button>
                </>
              ) : (
                <span className="flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">
                  <Lock className="h-3 w-3" />
                  {currentSet.editability.reason ?? 'Read-only result set'}
                </span>
              )}

              {targetDiffersFromDropdown && resultTarget && (
                <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300">
                  Bound to: {boundConnName ?? resultTarget.connectionId}
                  {resultTarget.database ? ` / ${resultTarget.database}` : ''}
                </span>
              )}
            </div>

            {totalPendingCount > 0 && (
              <div className="flex items-center gap-2">
                <span className="text-amber-300">{totalPendingCount} pending change(s)</span>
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

          {/* SQL Preview Drawer */}
          {previewStatements && (
            <div className="max-h-40 overflow-auto border-b border-amber-800/50 bg-amber-950/20 px-3 py-2 font-mono text-[11px] text-amber-200">
              <div className="mb-1 flex items-center justify-between text-amber-300">
                <span>Generated Transaction Preview ({previewStatements.length} statement(s))</span>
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

          {/* Virtualized Grid */}
          <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-auto">
            <table className="w-full border-collapse text-left font-mono text-xs">
              <thead className="sticky top-0 z-10 bg-zinc-900 text-zinc-300">
                <tr>
                  <th className="w-16 border-b border-r border-zinc-800 px-2 py-1.5 text-right text-[10px] text-zinc-500">
                    #
                  </th>
                  {currentSet.columns.map((col) => {
                    const canEdit = currentSet.editability.editable && editableColSet.has(col.name);
                    const sorted = sortState?.colOrdinal === col.ordinal ? sortState.dir : null;
                    return (
                      <th
                        key={col.ordinal}
                        onClick={() => toggleSort(col.ordinal)}
                        className="cursor-pointer border-b border-r border-zinc-800 px-2.5 py-1.5 font-medium hover:bg-zinc-800/70"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="flex items-center gap-1">
                            <span>{col.name}</span>
                            {!canEdit && <Lock className="h-2.5 w-2.5 text-zinc-600" />}
                          </span>
                          {sorted === 'asc' && <ArrowUp className="h-3 w-3 text-sky-400" />}
                          {sorted === 'desc' && <ArrowDown className="h-3 w-3 text-sky-400" />}
                        </div>
                        <div className="text-[10px] font-normal text-zinc-500">{col.dataTypeName}</div>
                      </th>
                    );
                  })}
                </tr>
              </thead>

              <tbody>
                {/* Staged INSERT Rows */}
                {pendingInserts.map((ins) => (
                  <tr key={ins.insertId} className="border-b border-emerald-900/50 bg-emerald-950/30">
                    <td className="border-r border-zinc-800/80 px-2 py-1 text-right text-[10px] text-emerald-400">
                      <div className="flex items-center justify-end gap-1">
                        <span>NEW</span>
                        <button
                          onClick={() => removePendingInsertRow(ins.insertId)}
                          className="rounded p-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-red-400"
                          title="Remove staged insert row"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    </td>
                    {currentSet.columns.map((col) => {
                      const canEdit = editableColSet.has(col.name);
                      const hasVal = Object.prototype.hasOwnProperty.call(ins.values, col.name);
                      const val = ins.values[col.name];
                      return (
                        <td key={col.ordinal} className="border-r border-zinc-800/60 px-1.5 py-0.5">
                          {canEdit ? (
                            <input
                              className="w-full rounded bg-zinc-950/80 px-1.5 py-0.5 text-xs text-emerald-200 outline-none focus:ring-1 focus:ring-emerald-500"
                              placeholder={col.allowDbNull ? 'NULL' : col.dataTypeName}
                              value={!hasVal || val === null ? '' : String(val)}
                              onChange={(e) =>
                                updatePendingInsertCell(
                                  ins.insertId,
                                  col.name,
                                  e.target.value === '' && col.allowDbNull ? null : e.target.value
                                )
                              }
                            />
                          ) : (
                            <span className="px-1 text-[10px] italic text-zinc-500">auto</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}

                {/* Top Virtual Spacer */}
                {rowVirtualizer.getVirtualItems().length > 0 && rowVirtualizer.getVirtualItems()[0].start > 0 && (
                  <tr>
                    <td
                      colSpan={currentSet.columns.length + 1}
                      style={{ height: `${rowVirtualizer.getVirtualItems()[0].start}px` }}
                    />
                  </tr>
                )}

                {/* Virtualized Data Rows */}
                {rowVirtualizer.getVirtualItems().map((vRow) => {
                  const { row, originalIndex } = displayedRows[vRow.index];
                  const isDeleted = pendingDeletes.includes(originalIndex);

                  return (
                    <tr
                      key={originalIndex}
                      style={{ height: `${vRow.size}px` }}
                      className={`group border-b border-zinc-900 ${
                        isDeleted ? 'bg-red-950/35 text-red-300 line-through opacity-75' : 'hover:bg-zinc-900/60'
                      }`}
                    >
                      <td className="border-r border-zinc-800/80 px-2 py-1 text-right text-[10px] text-zinc-500">
                        <div className="flex items-center justify-end gap-1">
                          {currentSet.editability.editable && (
                            <button
                              onClick={() => togglePendingDeleteRow(originalIndex)}
                              className={`rounded p-0.5 ${
                                isDeleted
                                  ? 'text-red-400'
                                  : 'text-zinc-600 opacity-0 hover:text-red-400 group-hover:opacity-100'
                              }`}
                              title={isDeleted ? 'Undo row delete' : 'Mark row for DELETE'}
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                          <span>{vRow.index + 1}</span>
                        </div>
                      </td>

                      {currentSet.columns.map((col) => {
                        const key = `${originalIndex}::${col.name}`;
                        const staged = pendingEdits[key];
                        const rawVal = staged ? staged.newValue : row[col.ordinal];
                        const isEditing = editingCell?.row === originalIndex && editingCell?.col === col.name;
                        const canEdit = currentSet.editability.editable && editableColSet.has(col.name) && !isDeleted;

                        return (
                          <td
                            key={col.ordinal}
                            onDoubleClick={() => {
                              if (!canEdit) return;
                              setEditingCell({
                                row: originalIndex,
                                col: col.name,
                                draft: rawVal === null || rawVal === undefined ? '' : String(rawVal),
                              });
                            }}
                            className={`group/cell relative max-w-xs truncate border-r border-zinc-800/60 px-2.5 py-1 ${
                              staged && !isDeleted ? 'bg-amber-500/20 text-amber-200' : ''
                            } ${canEdit ? 'cursor-text' : 'text-zinc-400'}`}
                          >
                            {isEditing ? (
                              <div className="flex items-center gap-1">
                                <input
                                  autoFocus
                                  className="min-w-0 flex-1 rounded bg-zinc-950 px-1 py-0.5 text-xs text-zinc-100 ring-1 ring-sky-500 outline-none"
                                  value={editingCell.draft}
                                  onChange={(e) => setEditingCell({ ...editingCell, draft: e.target.value })}
                                  onBlur={() => {
                                    stageCellEdit(
                                      originalIndex,
                                      col.name,
                                      row[col.ordinal],
                                      editingCell.draft === '' && col.allowDbNull ? null : editingCell.draft
                                    );
                                    setEditingCell(null);
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      stageCellEdit(
                                        originalIndex,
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
                                {col.allowDbNull && (
                                  <button
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      stageCellEdit(originalIndex, col.name, row[col.ordinal], null);
                                      setEditingCell(null);
                                    }}
                                    className="rounded bg-zinc-800 px-1 py-0.5 text-[9px] text-zinc-300 hover:bg-zinc-700"
                                    title="Set cell to NULL"
                                  >
                                    NULL
                                  </button>
                                )}
                              </div>
                            ) : (
                              <div className="flex items-center justify-between gap-1">
                                <span className="truncate">
                                  {rawVal === null || rawVal === undefined ? (
                                    <span className="italic text-zinc-600">NULL</span>
                                  ) : (
                                    String(rawVal)
                                  )}
                                </span>
                                {canEdit && (
                                  <button
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setPopoverEditor({
                                        mode: 'update',
                                        rowIndex: originalIndex,
                                        colName: col.name,
                                        allowNull: col.allowDbNull,
                                        originalValue: row[col.ordinal],
                                        draft: rawVal === null || rawVal === undefined ? '' : String(rawVal),
                                        isNull: rawVal === null || rawVal === undefined,
                                      });
                                    }}
                                    className="shrink-0 rounded p-0.5 text-zinc-500 opacity-0 hover:bg-zinc-800 hover:text-sky-300 group-hover/cell:opacity-100"
                                    title="Open multiline / JSON cell editor"
                                  >
                                    <Maximize2 className="h-2.5 w-2.5" />
                                  </button>
                                )}
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}

                {/* Bottom Virtual Spacer */}
                {rowVirtualizer.getVirtualItems().length > 0 && (
                  <tr>
                    <td
                      colSpan={currentSet.columns.length + 1}
                      style={{
                        height: `${Math.max(
                          0,
                          rowVirtualizer.getTotalSize() -
                            rowVirtualizer.getVirtualItems()[rowVirtualizer.getVirtualItems().length - 1].end
                        )}px`,
                      }}
                    />
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* Multiline / JSON / Explicit NULL Cell Popover Editor */}
      {popoverEditor && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
          onClick={() => setPopoverEditor(null)}
        >
          <div
            className="w-full max-w-lg rounded-lg border border-zinc-700 bg-zinc-950 text-xs shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
              <span className="font-mono font-medium text-zinc-100">Edit Cell: {popoverEditor.colName}</span>
              <button onClick={() => setPopoverEditor(null)} className="text-zinc-400 hover:text-zinc-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-4">
              <textarea
                autoFocus
                rows={8}
                disabled={popoverEditor.isNull}
                className="w-full rounded border border-zinc-700 bg-zinc-900 p-2.5 font-mono text-xs text-zinc-100 outline-none focus:border-sky-500 disabled:opacity-40"
                value={popoverEditor.draft}
                onChange={(e) => setPopoverEditor({ ...popoverEditor, draft: e.target.value })}
              />
              <div className="flex items-center justify-between">
                {popoverEditor.allowNull ? (
                  <label className="flex cursor-pointer items-center gap-2 text-zinc-300">
                    <input
                      type="checkbox"
                      checked={popoverEditor.isNull}
                      onChange={(e) => setPopoverEditor({ ...popoverEditor, isNull: e.target.checked })}
                    />
                    Set value to SQL <code className="text-amber-300">NULL</code>
                  </label>
                ) : (
                  <span className="text-zinc-500">Column is NOT NULL</span>
                )}

                <div className="flex gap-2">
                  <button
                    onClick={() => setPopoverEditor(null)}
                    className="rounded border border-zinc-700 px-3 py-1 text-zinc-300 hover:bg-zinc-800"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => {
                      const val = popoverEditor.isNull ? null : popoverEditor.draft;
                      if (popoverEditor.mode === 'update' && popoverEditor.rowIndex !== undefined) {
                        stageCellEdit(popoverEditor.rowIndex, popoverEditor.colName, popoverEditor.originalValue, val);
                      }
                      setPopoverEditor(null);
                    }}
                    className="rounded bg-sky-600 px-3 py-1 font-medium text-white hover:bg-sky-500"
                  >
                    Stage Value
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
