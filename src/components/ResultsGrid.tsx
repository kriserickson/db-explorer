import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDown,
  ArrowUp,
  Braces,
  Calendar,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  Download,
  Filter,
  ExternalLink,
  ListTree,
  Lock,
  Maximize2,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type { DatabaseKind, GeneratedStatement, GridChangesetRequest, QueryResultSet, ResultColumnInfo, ResultFilter } from '../api/types';
import { confirmDialog } from '../store/useDialogStore';
import {
  EMPTY_STAGED_CHANGES,
  getQueryHistoryRuns,
  stagedResultKey,
  schemaCacheKey,
  useWorkspaceStore,
} from '../store/useWorkspaceStore';
import { getTemporalColumnKind, isStringLikeType, parseTypedCellValue } from '../utils/cellValueParser';
import { isJsonCell, isJsonColumnType, isJsonTextValue, parseJsonText } from '../utils/jsonCell';
import { downloadTextFile, formatAsCsv, formatAsJson, formatAsSqlInserts } from '../utils/gridExport';
import { DateTimePicker } from './DateTimePicker';
import { JsonCellModal } from './JsonCellModal';
import { ContextMenu, type MenuAnchor, type MenuItem } from './ContextMenu';
import { GridColumnFilters } from './GridColumnFilters';
import {
  cellToServerFilter,
  foreignKeyLinks,
  relatedRowFilters,
  type ForeignKeyLink,
} from '../utils/foreignKeyLinks';
import { buildPreviewTableSql } from '../utils/sqlFormatting';
import { QueryHistoryPanel } from './QueryHistoryPanel';
import { QueryPlanPanel } from './QueryPlanPanel';

const ROW_NUM_COL_WIDTH = 64;
const ROW_HEIGHT = 28;
const MIN_COL_WIDTH = 72;
const MAX_COL_WIDTH = 800;
const PAGE_SIZE_OPTIONS = [50, 100, 250, 500, 1000];

function computeInitialColumnWidths(columns: ResultColumnInfo[], rows: (unknown | null)[][]): Record<number, number> {
  const sampleCount = Math.min(rows.length, 100);
  const widths: Record<number, number> = {};
  for (const col of columns) {
    let maxChars = Math.max(col.name.length + 3, col.dataTypeName.length);
    for (let r = 0; r < sampleCount; r++) {
      const cell = rows[r]?.[col.ordinal];
      const len = cell === null || cell === undefined ? 4 : String(cell).length;
      if (len > maxChars) maxChars = len;
    }
    const estimated = Math.round(maxChars * 7.6 + 38);
    widths[col.ordinal] = Math.max(96, Math.min(360, estimated));
  }
  return widths;
}

interface PopoverEditorState {
  rowIndex: number;
  colName: string;
  dataTypeName: string;
  allowNull: boolean;
  originalValue?: unknown;
  draft: string;
  isNull: boolean;
  error?: string | null;
}

type JsonModalState =
  | {
      kind: 'row';
      rowIndex: number;
      colName: string;
      dataTypeName: string;
      isJsonColumn: boolean;
      allowNull: boolean;
      readOnly: boolean;
      originalValue: unknown;
      currentValue: unknown;
    }
  | {
      kind: 'insert';
      insertId: string;
      colName: string;
      dataTypeName: string;
      isJsonColumn: boolean;
      allowNull: boolean;
      currentValue: unknown;
    };

export function ResultsGrid() {
  const {
    projects,
    schemas,
    tabs,
    activeTabId,
    queryRuns,
    gridPageSize,
    setActiveResultSetIndex,
    setActiveBottomTab,
    explainActiveStatement,
    clearActiveExplainPlan,
    stageCellEdit,
    addPendingInsertRow,
    updatePendingInsertCell,
    unsetPendingInsertCell,
    removePendingInsertRow,
    togglePendingDeleteRow,
    clearPendingEdits,
    clearPendingEditsForResult,
    markResultStale,
    rerunTabQuery,
    goToResultPage,
    setGridPageSize,
    sortActiveResult,
    filterActiveResult,
    openScratchTab,
    runActiveQuery,
    updateTabSessionStatus,
    beginTabSessionOp,
    endTabSessionOp,
    requestAiFixForError,
    openConnectionModal,
    setShowSshModal,
    activeProjectId,
    setStatusMessage,
  } = useWorkspaceStore();

  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;
  const historyRuns = useMemo(() => getQueryHistoryRuns(queryRuns, activeTab), [queryRuns, activeTab]);
  const queryResult = activeTab?.queryResult ?? null;
  const resultTarget = activeTab?.resultTarget ?? null;
  const activeResultSetIndex = activeTab?.activeResultSetIndex ?? 0;
  const isExecuting = Boolean(activeTab?.isExecuting);
  const bottomView = activeTab?.bottomTab ?? 'results';
  const explainPlan = activeTab?.explainPlan ?? null;
  const setBottomView = (next: 'results' | 'plan' | 'history') => setActiveBottomTab(next);
  const [editingCell, setEditingCell] = useState<{ row: number; col: string; dataTypeName: string; draft: string } | null>(null);
  const [insertDrafts, setInsertDrafts] = useState<Record<string, string>>({});
  const [insertErrors, setInsertErrors] = useState<Record<string, string>>({});
  const [cellValidationError, setCellValidationError] = useState<string | null>(null);
  const [popoverEditor, setPopoverEditor] = useState<PopoverEditorState | null>(null);
  const [jsonModal, setJsonModal] = useState<JsonModalState | null>(null);
  const [previewStatements, setPreviewStatements] = useState<GeneratedStatement[] | null>(null);
  const [applying, setApplying] = useState(false);
  const [gridFilter, setGridFilter] = useState('');
  const [showColumnFilters, setShowColumnFilters] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [cellMenu, setCellMenu] = useState<{ anchor: MenuAnchor; items: MenuItem[] } | null>(null);
  const [columnWidths, setColumnWidths] = useState<Record<number, number>>({});
  const lastColSigRef = useRef<string>('');

  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const readOnlyResult = projects.find((p) => p.id === resultTarget?.projectId)
    ?.connections.find((c) => c.id === resultTarget?.connectionId)?.readOnly;

  const resultSets: QueryResultSet[] = useMemo(() => {
    if (!queryResult) return [];
    const sets = queryResult.resultSets?.length ? queryResult.resultSets : [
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
    return readOnlyResult ? sets.map((result) => ({
      ...result, editability: { editable: false, reason: 'This connection is read-only.', keyColumns: [], editableColumns: [] },
    })) : sets;
  }, [queryResult, readOnlyResult]);

  const currentSet = resultSets[activeResultSetIndex] ?? resultSets[0] ?? null;

  // Bind staged edits strictly to (resultTarget.queryId, currentSet.index)
  const activeStaged = useMemo(() => {
    if (!activeTab || !resultTarget || !currentSet || readOnlyResult) return EMPTY_STAGED_CHANGES;
    return activeTab.stagedByResult[stagedResultKey(resultTarget.queryId, currentSet.index)] ?? EMPTY_STAGED_CHANGES;
  }, [activeTab, resultTarget, currentSet, readOnlyResult]);

  const pendingEdits = activeStaged.edits;
  const pendingInserts = activeStaged.inserts;
  const pendingDeletes = activeStaged.deletes;

  const editableColSet = useMemo(
    () => new Set(currentSet?.editability.editableColumns ?? []),
    [currentSet]
  );

  const boundConnection = useMemo(() => {
    if (!resultTarget) return null;
    return (
      projects
        .find((p) => p.id === resultTarget.projectId)
        ?.connections.find((c) => c.id === resultTarget.connectionId) ?? null
    );
  }, [projects, resultTarget]);

  const boundKind: DatabaseKind = boundConnection?.kind ?? 'Sqlite';
  const resultSchema = resultTarget && (schemas[schemaCacheKey(resultTarget.connectionId, resultTarget.database)] ??
    schemas[schemaCacheKey(resultTarget.connectionId, null)]);
  const relatedLinks = useMemo(() => currentSet && resultSchema
    ? foreignKeyLinks(currentSet.columns, resultSchema.objects, {
        schema: currentSet.editability.targetSchema, table: currentSet.editability.targetTable,
      })
    : null, [currentSet, resultSchema]);

  const canServerPageAndSort = Boolean(
    (queryResult?.canPageAndSort ?? resultTarget?.canPageAndSort) && resultSets.length === 1
  );
  const currentPage = queryResult?.page ?? resultTarget?.page ?? 1;
  const currentPageSize = queryResult?.pageSize ?? resultTarget?.pageSize ?? gridPageSize;
  const hasMoreRows = Boolean(queryResult?.hasMore);
  const serverSortColumn = queryResult?.sortColumn ?? resultTarget?.sortColumn ?? null;
  const serverSortDirection = queryResult?.sortDirection ?? resultTarget?.sortDirection ?? null;

  // Compute deterministic fixed column widths once per column signature (never recalculated on scroll or edit!)
  const columnSignature = useMemo(() => {
    if (!currentSet) return '';
    return `${activeTab?.tabId ?? ''}|${currentSet.index}|${currentSet.columns.map((c) => `${c.ordinal}:${c.name}:${c.dataTypeName}`).join(',')}`;
  }, [activeTab?.tabId, currentSet]);

  const defaultColumnWidths = useMemo(() => {
    if (!currentSet) return {};
    return computeInitialColumnWidths(currentSet.columns, currentSet.rows);
    // Intentionally compute initial widths per column signature rather than recomputing on every page change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columnSignature]);

  useEffect(() => {
    if (columnSignature !== lastColSigRef.current) {
      lastColSigRef.current = columnSignature;
      setColumnWidths(defaultColumnWidths);
      setEditingCell(null);
      setJsonModal(null);
      setCellValidationError(null);
    }
  }, [columnSignature, defaultColumnWidths]);

  // Reset scroll to top when a new query result (e.g. next page or server sort) arrives
  useEffect(() => {
    scrollContainerRef.current?.scrollTo({ top: 0 });
  }, [queryResult?.queryId]);

  const effectiveColumnWidths = useMemo(() => {
    if (!currentSet) return {};
    const resolved: Record<number, number> = {};
    for (const col of currentSet.columns) {
      resolved[col.ordinal] = columnWidths[col.ordinal] ?? defaultColumnWidths[col.ordinal] ?? 140;
    }
    return resolved;
  }, [currentSet, columnWidths, defaultColumnWidths]);

  const totalTableWidth = useMemo(() => {
    if (!currentSet) return ROW_NUM_COL_WIDTH;
    return currentSet.columns.reduce(
      (sum, col) => sum + (effectiveColumnWidths[col.ordinal] ?? 140),
      ROW_NUM_COL_WIDTH
    );
  }, [currentSet, effectiveColumnWidths]);

  const startColumnResize = (colOrdinal: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = effectiveColumnWidths[colOrdinal] ?? 140;

    const onMouseMove = (moveEvent: MouseEvent) => {
      const nextWidth = Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, startWidth + (moveEvent.clientX - startX)));
      setColumnWidths((prev) => ({ ...prev, [colOrdinal]: nextWidth }));
    };
    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const displayedRows = useMemo(() => {
    if (!currentSet) return [];
    const q = gridFilter.trim().toLowerCase();
    const indexed = currentSet.rows.map((row, originalIndex) => ({ row, originalIndex }));

    if (!q) return indexed;
    return indexed.filter(({ row }) =>
      row.some((cell) => cell !== null && cell !== undefined && String(cell).toLowerCase().includes(q))
    );
  }, [currentSet, gridFilter]);

  const rowVirtualizer = useVirtualizer({
    count: displayedRows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => ROW_HEIGHT,
    getItemKey: (index) => displayedRows[index]?.originalIndex ?? index,
    overscan: 15,
  });

  const totalPendingCount =
    Object.keys(pendingEdits).length + pendingInserts.length + pendingDeletes.length;

  const hasInsertErrors = Object.keys(insertErrors).length > 0;

  const buildChangeset = (): GridChangesetRequest | null => {
    if (!currentSet || !resultTarget || !currentSet.editability.editable || isExecuting) {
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
    const columnTypes: Record<string, string> = {};
    for (const col of currentSet.columns) {
      columnTypes[col.name] = col.dataTypeName;
    }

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
      sessionId: resultTarget.sessionId ?? null,
      columnTypes,
    };
  };

  const commitInlineEdit = (
    rowIndex: number,
    colName: string,
    dataTypeName: string,
    originalValue: unknown,
    draft: string
  ) => {
    const parsed = parseTypedCellValue(draft, dataTypeName);
    if (!parsed.ok) {
      setCellValidationError(`${colName}: ${parsed.error}`);
      return;
    }
    setCellValidationError(null);
    stageCellEdit(rowIndex, colName, originalValue, parsed.value);
    setEditingCell(null);
  };

  const handleInsertInputChange = (
    insertId: string,
    colName: string,
    dataTypeName: string,
    raw: string
  ) => {
    const draftKey = `${insertId}::${colName}`;
    setInsertDrafts((d) => ({ ...d, [draftKey]: raw }));

    // Empty input on non-string column reverts to omitted (DB default); on string column binds ""
    if (raw === '' && !isStringLikeType(dataTypeName)) {
      setInsertErrors((e) => {
        const next = { ...e };
        delete next[draftKey];
        return next;
      });
      unsetPendingInsertCell(insertId, colName);
      return;
    }

    const parsed = parseTypedCellValue(raw, dataTypeName);
    if (!parsed.ok) {
      setInsertErrors((e) => ({ ...e, [draftKey]: parsed.error }));
      return;
    }

    setInsertErrors((e) => {
      const next = { ...e };
      delete next[draftKey];
      return next;
    });
    updatePendingInsertCell(insertId, colName, parsed.value);
  };

  const handlePreview = async () => {
    if (hasInsertErrors) {
      setStatusMessage('Fix invalid typed values in staged new rows before previewing.');
      return;
    }
    const cs = buildChangeset();
    if (!cs) return;
    const res = await api.previewGridChanges(cs);
    setPreviewStatements(res.statements);
  };

  const handleApply = async () => {
    if (hasInsertErrors) {
      setStatusMessage('Fix invalid typed values in staged new rows before applying.');
      return;
    }
    const cs = buildChangeset();
    if (!cs || !activeTab || activeTab.isResettingSession || !resultTarget || !currentSet) return;

    const originTabId = activeTab.tabId;
    const originTarget = { ...resultTarget };
    const originResultSetIndex = currentSet.index;

    setApplying(true);
    beginTabSessionOp(originTarget.projectId, originTabId);
    try {
      const res = await api.applyGridChanges(cs);
      if (res.session) {
        updateTabSessionStatus(originTarget.projectId, originTabId, res.session);
      }
      if (res.error) {
        setStatusMessage(`Grid apply failed: ${res.error}`);
      } else {
        setPreviewStatements(null);
        setInsertDrafts({});
        setInsertErrors({});
        clearPendingEditsForResult(originTarget.projectId, originTabId, originTarget.queryId, originResultSetIndex);
        const appliedInOpenTx = Boolean(res.session?.inTransaction);
        setStatusMessage(
          appliedInOpenTx
            ? `Applied ${res.affectedRows} row change(s) in active transaction (uncommitted).`
            : `Committed ${res.affectedRows} row change(s) in transaction.`
        );

        // Only auto-refresh if the original query was a single read-only SELECT statement
        if (originTarget.safeToRefresh) {
          await rerunTabQuery(originTarget.projectId, originTabId, originTarget);
        } else {
          markResultStale(originTarget.projectId, originTabId, originTarget.queryId);
          setStatusMessage(
            appliedInOpenTx
              ? `Applied ${res.affectedRows} row change(s) in active transaction (uncommitted). Script not auto-re-executed because it contains multiple or non-SELECT statements.`
              : `Committed ${res.affectedRows} row change(s). Script not auto-re-executed because it contains multiple or non-SELECT statements.`
          );
        }
      }
    } finally {
      endTabSessionOp(originTarget.projectId, originTabId);
      setApplying(false);
    }
  };

  const handleExport = async (mode: 'copy-csv' | 'copy-json' | 'copy-sql' | 'dl-csv' | 'dl-json') => {
    if (!currentSet) return;
    setShowExportMenu(false);
    const rows = displayedRows.map((d) => d.row);
    const tableName = currentSet.editability.targetTable ?? 'query_results';
    const targetSchema = currentSet.editability.targetSchema;

    if (mode === 'copy-csv') {
      await navigator.clipboard.writeText(formatAsCsv(currentSet.columns, rows));
      setStatusMessage(`Copied ${rows.length} rows as CSV`);
    } else if (mode === 'copy-json') {
      await navigator.clipboard.writeText(formatAsJson(currentSet.columns, rows));
      setStatusMessage(`Copied ${rows.length} rows as JSON`);
    } else if (mode === 'copy-sql') {
      await navigator.clipboard.writeText(
        formatAsSqlInserts(boundKind, targetSchema, tableName, currentSet.columns, rows)
      );
      setStatusMessage(`Copied ${rows.length} ${boundKind} SQL INSERT statements`);
    } else if (mode === 'dl-csv') {
      downloadTextFile(`${tableName}.csv`, formatAsCsv(currentSet.columns, rows), 'text/csv;charset=utf-8');
      setStatusMessage(`Downloaded ${tableName}.csv`);
    } else if (mode === 'dl-json') {
      downloadTextFile(`${tableName}.json`, formatAsJson(currentSet.columns, rows), 'application/json');
      setStatusMessage(`Downloaded ${tableName}.json`);
    }
  };

  const confirmDiscardIfPending = async (actionLabel: string): Promise<boolean> => {
    if (totalPendingCount === 0) return true;
    return confirmDialog({
      title: 'Discard Pending Grid Changes?',
      message: `You have ${totalPendingCount} unstaged/pending grid change(s). ${actionLabel} will re-query the server and discard those edits.`,
      confirmLabel: 'Discard & Continue',
      destructive: true,
    });
  };

  const handleServerSort = async (colName: string) => {
    if (!canServerPageAndSort || isExecuting) return;
    if (!(await confirmDiscardIfPending('Sorting'))) return;

    setEditingCell(null);
    setPreviewStatements(null);
    if (serverSortColumn !== colName) {
      await sortActiveResult(colName, 'asc');
    } else if (serverSortDirection === 'asc') {
      await sortActiveResult(colName, 'desc');
    } else {
      await sortActiveResult(null, null);
    }
  };

  const handlePageChange = async (nextPage: number) => {
    if (!canServerPageAndSort || isExecuting || nextPage < 1) return;
    if (!(await confirmDiscardIfPending('Changing page'))) return;
    setEditingCell(null);
    setPreviewStatements(null);
    await goToResultPage(nextPage);
  };

  const handlePageSizeChange = async (nextSize: number) => {
    if (isExecuting) return;
    if (canServerPageAndSort && !(await confirmDiscardIfPending('Changing page size'))) return;
    setEditingCell(null);
    setPreviewStatements(null);
    await setGridPageSize(nextSize);
  };

  const handleColumnFilters = async (filters: ResultFilter[]) => {
    if (!(await confirmDiscardIfPending('Filtering'))) return;
    setEditingCell(null);
    setPreviewStatements(null);
    setGridFilter('');
    await filterActiveResult(filters);
  };

  const followForeignKey = (schema: string, table: string, filters: ResultFilter[]) => {
    if (!resultTarget || !boundConnection || activeProjectId !== resultTarget.projectId) return;
    const database = boundKind === 'MySql' ? schema : resultTarget.database;
    const sql = `-- Related records\n${buildPreviewTableSql(boundKind, schema, table)}`;
    openScratchTab({ title: `Related · ${table}`, content: sql, connectionId: boundConnection.id, database });
    void runActiveQuery(sql, { connectionId: boundConnection.id, database, filters });
  };

  const openCellContextMenu = (
    event: React.MouseEvent<HTMLDivElement>,
    col: ResultColumnInfo,
    row: (unknown | null)[],
    rawVal: unknown,
    originalIndex: number,
    canEdit: boolean
  ) => {
    event.preventDefault();
    if (!currentSet) return;
    const items: MenuItem[] = [];

    const isJsonCol = isJsonColumnType(col.dataTypeName);
    const isJson = isJsonCol || isJsonTextValue(rawVal);

    if (isJson) {
      items.push({
        label: canEdit ? 'View / Edit JSON…' : 'View JSON…',
        action: () => {
          setJsonModal({
            kind: 'row',
            rowIndex: originalIndex,
            colName: col.name,
            dataTypeName: col.dataTypeName,
            isJsonColumn: isJsonCol,
            allowNull: col.allowDbNull,
            readOnly: !canEdit,
            originalValue: row[col.ordinal],
            currentValue: rawVal,
          });
        },
      });
    }

    // 1. Related Rows: links on the clicked cell first, then unambiguous row-level links from other columns
    const collectedLinks: ForeignKeyLink[] = [];
    const seenLinkIds = new Set<string>();
    const pushLink = (link: ForeignKeyLink) => {
      const id = `${link.direction}:${link.name}:${link.schema}.${link.table}:${link.pairs.map((p) => p.ordinal).join(',')}`;
      if (seenLinkIds.has(id)) return;
      seenLinkIds.add(id);
      collectedLinks.push(link);
    };
    const cellLinks = relatedLinks?.get(col.ordinal) ?? [];
    for (const link of cellLinks) pushLink(link);
    if (relatedLinks) {
      const cellLinkKeys = new Set(cellLinks.map((l) => `${l.direction}:${l.name}:${l.schema}.${l.table}`));
      for (const links of relatedLinks.values()) {
        for (const link of links) {
          if (!link.unambiguousInRow) continue;
          if (cellLinkKeys.has(`${link.direction}:${link.name}:${link.schema}.${link.table}`)) continue;
          pushLink(link);
        }
      }
    }

    const relatedMenuItems: MenuItem[] = [];
    for (const link of collectedLinks) {
      const filters = relatedRowFilters(link, row, boundKind);
      if (!filters) continue;
      const keyPreview = filters.map((f) => `${f.column} = ${f.value}`).join(', ');
      const label =
        link.direction === 'outgoing'
          ? `Open related ${link.table} (${keyPreview})`
          : `Open referencing ${link.table} (${keyPreview})`;
      relatedMenuItems.push({
        label,
        action: () => followForeignKey(link.schema, link.table, filters),
      });
    }
    if (relatedMenuItems.length > 3) {
      items.push({ label: 'Related Rows', children: relatedMenuItems });
    } else {
      items.push(...relatedMenuItems);
    }

    // 2. Server-side "Filter by this value" actions
    if (queryResult?.canFilter && !isExecuting) {
      const activeFilters = resultTarget?.filters ?? [];
      const quickFilter = cellToServerFilter(col, rawVal, boundKind);
      if (quickFilter) {
        const valueLabel =
          quickFilter.operator === 'is-null' ? 'Filter where NULL' : 'Filter by this value';
        items.push({
          label: valueLabel,
          action: () => void handleColumnFilters([quickFilter]),
        });
        const alreadyPresent = activeFilters.some(
          (f) => f.column === quickFilter.column && f.operator === quickFilter.operator && f.value === quickFilter.value
        );
        if (activeFilters.length > 0 && activeFilters.length < 8 && !alreadyPresent) {
          items.push({
            label: 'Add filter for this value',
            action: () => void handleColumnFilters([...activeFilters, quickFilter]),
          });
        }
      }
      if (activeFilters.length > 0) {
        items.push({
          label: 'Clear server filters',
          action: () => void handleColumnFilters([]),
        });
      }
    }

    // 3. Copy cell value
    if (isJson && rawVal !== null && rawVal !== undefined) {
      const parsedJson = parseJsonText(String(rawVal), 2);
      if (parsedJson.ok) {
        items.push({
          label: 'Copy formatted JSON',
          action: () => {
            void navigator.clipboard?.writeText(parsedJson.pretty);
            setStatusMessage(`Copied formatted JSON from ${col.name}`);
          },
        });
        items.push({
          label: 'Copy minified JSON',
          action: () => {
            void navigator.clipboard?.writeText(parsedJson.minified);
            setStatusMessage(`Copied minified JSON from ${col.name}`);
          },
        });
      }
    }

    items.push({
      label: 'Copy value',
      action: () => {
        const text = rawVal === null || rawVal === undefined ? 'NULL' : String(rawVal);
        void navigator.clipboard?.writeText(text);
        setStatusMessage(`Copied ${col.name} value`);
      },
    });

    if (items.length > 0) {
      setCellMenu({
        anchor: { x: event.clientX, y: event.clientY, element: event.currentTarget },
        items,
      });
    }
  };

  const explainOrigin = useMemo(() => {
    if (!explainPlan) return { label: null as string | null, differs: false };
    const conn =
      projects
        .find((p) => p.id === activeProjectId)
        ?.connections.find((c) => c.id === explainPlan.connectionId) ?? null;
    const baseName = conn?.name ?? explainPlan.connectionId;
    const effectiveDb = explainPlan.database ?? conn?.database ?? null;
    const label = effectiveDb ? `${baseName} / ${effectiveDb}` : baseName;
    const differs = Boolean(
      activeTab &&
      (explainPlan.connectionId !== activeTab.connectionId ||
        (explainPlan.database ?? null) !== (activeTab.database ?? null))
    );
    return { label, differs };
  }, [explainPlan, projects, activeProjectId, activeTab]);

  const targetDiffersFromDropdown =
    resultTarget &&
    activeTab &&
    (resultTarget.connectionId !== activeTab.connectionId || resultTarget.database !== activeTab.database);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Sub-tabs: Result Sets + Query History */}
      <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-950 px-2 text-xs select-none">
        <div className="flex items-center gap-0.5 overflow-x-auto">
          {resultSets.length > 0 ? (
            resultSets.map((rs) => {
              const isSelected = bottomView === 'results' && activeResultSetIndex === rs.index;
              const rsStaged = resultTarget
                ? activeTab?.stagedByResult[stagedResultKey(resultTarget.queryId, rs.index)]
                : undefined;
              const rsPending =
                (rsStaged ? Object.keys(rsStaged.edits).length + rsStaged.inserts.length + rsStaged.deletes.length : 0);

              return (
                <button
                  key={rs.index}
                  onClick={() => {
                    setBottomView('results');
                    if (activeResultSetIndex !== rs.index) {
                      setActiveResultSetIndex(rs.index);
                      setPreviewStatements(null);
                      setEditingCell(null);
                      setJsonModal(null);
                    }
                  }}
                  className={`flex items-center gap-1 border-b-2 px-3 py-1.5 text-[11px] font-medium transition ${
                    isSelected
                      ? 'border-sky-500 text-sky-300'
                      : 'border-transparent text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <span>
                    {rs.label} <span className="text-zinc-500">({rs.rows.length})</span>
                  </span>
                  {rsPending > 0 && <span className="h-1.5 w-1.5 rounded-full bg-amber-400" title={`${rsPending} staged edit(s)`} />}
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
            type="button"
            onClick={() => setBottomView('plan')}
            className={`flex items-center gap-1 border-b-2 px-3 py-1.5 text-[11px] font-medium transition ${
              bottomView === 'plan'
                ? 'border-sky-500 text-sky-300'
                : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <ListTree className="h-3 w-3" />
            Explain Plan
            {explainPlan?.loading && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />}
            {!explainPlan?.loading && explainPlan?.plan && <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />}
            {!explainPlan?.loading && explainPlan?.error && <span className="h-1.5 w-1.5 rounded-full bg-red-400" />}
          </button>

          <button
            type="button"
            onClick={() => setBottomView('history')}
            className={`flex items-center gap-1 border-b-2 px-3 py-1.5 text-[11px] font-medium transition ${
              bottomView === 'history'
                ? 'border-sky-500 text-sky-300'
                : 'border-transparent text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Clock className="h-3 w-3" />
            Query History <span className="text-zinc-500">({historyRuns.length})</span>
          </button>
        </div>

        {bottomView === 'results' && currentSet && !queryResult?.error && (
          <div className="relative flex items-center gap-2 py-1">
            <div className="flex w-44 items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5">
              <Search className="h-3 w-3 text-zinc-500" />
              <input
                className="w-full bg-transparent text-[11px] text-zinc-200 outline-none placeholder:text-zinc-600"
                aria-label="Search this page"
                placeholder="Search this page…"
                value={gridFilter}
                onChange={(e) => setGridFilter(e.target.value)}
              />
            </div>

            {queryResult?.canFilter && (
              <button type="button" aria-expanded={showColumnFilters} onClick={() => setShowColumnFilters((open) => !open)}
                className="flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-zinc-700 hover:text-zinc-100">
                <Filter className="h-3 w-3" /> Filters{resultTarget?.filters?.length ? ` (${resultTarget.filters.length})` : ''}
              </button>
            )}
            <button
              onClick={() => setShowExportMenu((v) => !v)}
              className="flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
            >
              <Download className="h-3 w-3" />
              Export
            </button>

            {showExportMenu && (
              <div
                className="absolute top-full right-0 z-30 mt-1 w-48 rounded-md border border-zinc-700 bg-zinc-900 py-1 text-xs shadow-xl"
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
                  <Code2 className="h-3 w-3" /> Copy {boundKind} INSERTs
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
      {bottomView === 'results' && showColumnFilters && queryResult?.canFilter && currentSet && activeTab && (
        <GridColumnFilters key={`${activeTab.tabId}:${resultTarget?.queryId ?? ""}`} columns={currentSet.columns} applied={resultTarget?.filters ?? []}
          apply={handleColumnFilters} close={() => setShowColumnFilters(false)} busy={isExecuting} />
      )}

      {bottomView === 'plan' ? (
        <QueryPlanPanel
          explainPlan={explainPlan}
          originLabel={explainOrigin.label}
          targetDiffersFromEditor={explainOrigin.differs}
          onRerun={(sql) => void explainActiveStatement(sql)}
          onClear={clearActiveExplainPlan}
        />
      ) : bottomView === 'history' ? (
        <QueryHistoryPanel key={activeTabId} queryRuns={historyRuns} scope={activeTab?.historyScope ?? 'tab'} />
      ) : !queryResult ? (
        <div className="flex flex-1 items-center justify-center text-xs text-zinc-500">
          Press <kbd className="mx-1 rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">Ctrl+Enter</kbd> or click Run to execute SQL.
        </div>
      ) : queryResult.error ? (
        <div className="flex-1 overflow-auto p-4 font-mono text-xs text-red-400">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-sans font-semibold text-red-300">
              {queryResult.unreadableCredential ? 'Connection Credential Error' : 'Query Error'}
            </span>
            {queryResult.unreadableCredential ? (
              <button
                disabled={
                  resultTarget?.projectId !== activeProjectId ||
                  (queryResult.unreadableCredential === 'DatabasePassword' && !boundConnection)
                }
                onClick={() => {
                  if (queryResult.unreadableCredential === 'DatabasePassword') {
                    if (!boundConnection) return;
                    openConnectionModal(boundConnection);
                  } else {
                    setShowSshModal(true, boundConnection?.sshProfileId ?? null);
                  }
                }}
                className="flex items-center gap-1.5 rounded bg-sky-600 px-2.5 py-1 font-sans text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
              >
                <Pencil className="h-3.5 w-3.5" />
                {queryResult.unreadableCredential === 'DatabasePassword' ? 'Edit Connection' : 'Open SSH Profiles'}
              </button>
            ) : (
              <button
                onClick={() => {
                  const projectId = resultTarget?.projectId ?? useWorkspaceStore.getState().activeProjectId;
                  if (!projectId) return;
                  requestAiFixForError({
                    projectId,
                    connectionId: resultTarget?.connectionId ?? activeTab?.connectionId ?? null,
                    database: resultTarget?.database ?? activeTab?.database ?? null,
                    sql: resultTarget?.sql ?? activeTab?.content ?? '',
                    errorMessage: queryResult.error!,
                  });
                }}
                className="flex items-center gap-1.5 rounded bg-sky-600 px-2.5 py-1 font-sans text-xs font-medium text-white hover:bg-sky-500"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Fix with AI
              </button>
            )}
          </div>
          <pre className="whitespace-pre-wrap rounded border border-red-900/60 bg-red-950/30 p-3">{queryResult.error}</pre>
        </div>
      ) : !currentSet ? null : (
        <>
          {/* Editability, Pagination & Staged Changeset Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/60 px-3 py-1.5 text-xs">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-zinc-300">
                {canServerPageAndSort && currentSet.rows.length > 0 ? (
                  <>
                    Rows {(currentPage - 1) * currentPageSize + 1}–
                    {(currentPage - 1) * currentPageSize + currentSet.rows.length}
                    {gridFilter ? ` (${displayedRows.length} shown)` : ''}
                    {hasMoreRows ? '+' : ''} · {queryResult.durationMs} ms
                  </>
                ) : (
                  <>
                    {displayedRows.length}
                    {gridFilter ? ` / ${currentSet.rows.length}` : ''} rows{' '}
                    {currentSet.truncated ? '(truncated)' : ''} · {queryResult.durationMs} ms
                  </>
                )}
              </span>

              {canServerPageAndSort && (
                <div className="flex items-center gap-1 rounded border border-zinc-800 bg-zinc-950/70 px-1.5 py-0.5 text-[11px]">
                  <button
                    type="button"
                    disabled={currentPage <= 1 || isExecuting}
                    onClick={() => void handlePageChange(currentPage - 1)}
                    className="flex items-center rounded px-1 py-0.5 text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-35"
                    title="Previous page"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    Prev
                  </button>
                  <span className="px-1.5 font-mono text-zinc-400">
                    Page <span className="text-zinc-100">{currentPage}</span>
                    {hasMoreRows ? '+' : ''}
                  </span>
                  <button
                    type="button"
                    disabled={!hasMoreRows || isExecuting}
                    onClick={() => void handlePageChange(currentPage + 1)}
                    className="flex items-center rounded px-1 py-0.5 text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-35"
                    title="Next page"
                  >
                    Next
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                  <span className="mx-0.5 h-3 w-px bg-zinc-800" />
                  <select
                    value={currentPageSize}
                    disabled={isExecuting}
                    onChange={(e) => void handlePageSizeChange(Number(e.target.value))}
                    className="bg-transparent text-[11px] text-zinc-300 outline-none hover:text-zinc-100 disabled:opacity-40"
                    title="Rows per page"
                    aria-label="Rows per page"
                  >
                    {PAGE_SIZE_OPTIONS.map((sz) => (
                      <option key={sz} value={sz} className="bg-zinc-950 text-zinc-100">
                        {sz} / page
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {serverSortColumn && (
                <span className="flex items-center gap-1 rounded bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300">
                  Sorted: {serverSortColumn} {serverSortDirection?.toUpperCase()}
                  <button
                    type="button"
                    disabled={isExecuting}
                    onClick={() => void handleServerSort(serverSortColumn)}
                    className="ml-0.5 rounded hover:bg-sky-500/20"
                    title="Cycle or clear server sort"
                  >
                    {serverSortDirection === 'asc' ? (
                      <ArrowUp className="h-3 w-3" />
                    ) : (
                      <ArrowDown className="h-3 w-3" />
                    )}
                  </button>
                </span>
              )}

              {(resultTarget?.filters ?? []).map((filter, idx) => (
                <span
                  key={`${filter.column}:${filter.operator}:${filter.value ?? ''}:${idx}`}
                  className="flex items-center gap-1 rounded bg-violet-500/15 px-2 py-0.5 text-[11px] text-violet-300"
                >
                  <Filter className="h-2.5 w-2.5 shrink-0" />
                  <span className="max-w-44 truncate">
                    {filter.column}{' '}
                    {filter.operator === 'equals'
                      ? `= ${filter.value ?? ''}`
                      : filter.operator === 'contains'
                        ? `~ ${filter.value ?? ''}`
                        : filter.operator === 'is-null'
                          ? 'IS NULL'
                          : 'IS NOT NULL'}
                  </span>
                  <button
                    type="button"
                    disabled={isExecuting}
                    aria-label={`Remove server filter on ${filter.column}`}
                    onClick={() => {
                      const next = (resultTarget?.filters ?? []).filter((_, i) => i !== idx);
                      void handleColumnFilters(next);
                    }}
                    className="ml-0.5 rounded hover:bg-violet-500/25"
                    title="Remove server filter"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}

              {isExecuting ? (
                <span className="rounded bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300">
                  Executing replacement query… editing paused
                </span>
              ) : currentSet.editability.editable ? (
                <>
                  <span className="flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">
                    <Pencil className="h-3 w-3" />
                    Editable ({currentSet.editability.targetTable} · Key: {currentSet.editability.keyColumns.join(', ')})
                  </span>
                  <button
                    onClick={addPendingInsertRow}
                    disabled={isExecuting}
                    className="flex items-center gap-1 rounded border border-emerald-700/60 bg-emerald-950/40 px-2 py-0.5 text-[11px] text-emerald-300 hover:bg-emerald-900/50 disabled:opacity-40"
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
                  Bound to: {boundConnection?.name ?? resultTarget.connectionId}
                  {resultTarget.database ? ` / ${resultTarget.database}` : ''}
                </span>
              )}
            </div>

            {totalPendingCount > 0 && !isExecuting && (
              <div className="flex items-center gap-2">
                <span className="text-amber-300">{totalPendingCount} pending change(s)</span>
                <button
                  onClick={() => void handlePreview()}
                  disabled={hasInsertErrors}
                  className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
                >
                  <Code2 className="h-3 w-3" /> Preview SQL
                </button>
                <button
                  onClick={() => void handleApply()}
                  disabled={applying || hasInsertErrors}
                  className="flex items-center gap-1 rounded bg-amber-600 px-2.5 py-0.5 font-medium text-white hover:bg-amber-500 disabled:opacity-50"
                >
                  <Check className="h-3 w-3" /> {applying ? 'Applying…' : 'Apply'}
                </button>
                <button
                  onClick={() => {
                    clearPendingEdits();
                    setPreviewStatements(null);
                    setInsertDrafts({});
                    setInsertErrors({});
                    setCellValidationError(null);
                  }}
                  className="flex items-center gap-1 rounded border border-zinc-700 px-2 py-0.5 text-zinc-400 hover:text-zinc-200"
                >
                  <Undo2 className="h-3 w-3" /> Discard
                </button>
              </div>
            )}
          </div>

          {/* Stale Notice (when Apply committed on a multi-statement/non-SELECT script) */}
          {activeTab?.resultStale && (
            <div className="border-b border-amber-800/50 bg-amber-950/25 px-3 py-1.5 text-[11px] text-amber-200">
              Changes were committed to the database, but this grid was not auto-refreshed because the script contains
              multiple or non-SELECT statements. Re-run the relevant SELECT query manually to view updated rows.
            </div>
          )}

          {/* Type Validation Banner */}
          {(cellValidationError || hasInsertErrors) && (
            <div className="flex items-center justify-between border-b border-red-900/60 bg-red-950/30 px-3 py-1.5 text-[11px] text-red-300">
              <span>{cellValidationError ?? Object.values(insertErrors)[0]}</span>
              {cellValidationError && (
                <button onClick={() => setCellValidationError(null)} className="text-zinc-400 hover:text-zinc-100">
                  Dismiss
                </button>
              )}
            </div>
          )}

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

          {/* Virtualized Fixed-Layout Grid (absolute translateY rows + overflow-anchor: none prevents scroll jumps) */}
          <div
            ref={scrollContainerRef}
            style={{ overflowAnchor: 'none' }}
            className="min-h-0 flex-1 overflow-auto font-mono text-xs"
          >
            <div style={{ width: `${totalTableWidth}px` }} className="relative">
              {/* Sticky Header */}
              <div
                role="row"
                className="sticky top-0 z-20 flex bg-zinc-900 text-zinc-300"
                style={{ width: `${totalTableWidth}px` }}
              >
                <div
                  role="columnheader"
                  style={{ width: `${ROW_NUM_COL_WIDTH}px` }}
                  className="shrink-0 border-b border-r border-zinc-800 px-2 py-1.5 text-right text-[10px] text-zinc-500"
                >
                  #
                </div>
                {currentSet.columns.map((col) => {
                  const canEdit = currentSet.editability.editable && editableColSet.has(col.name) && !isExecuting;
                  const sorted = serverSortColumn === col.name ? serverSortDirection : null;
                  const colW = effectiveColumnWidths[col.ordinal] ?? 140;
                  return (
                    <div
                      key={col.ordinal}
                      role="columnheader"
                      style={{ width: `${colW}px` }}
                      onClick={() => void handleServerSort(col.name)}
                      title={
                        canServerPageAndSort
                          ? `Click to sort "${col.name}" on server`
                          : 'Server-side sorting is available for single SELECT queries'
                      }
                      className={`relative shrink-0 select-none overflow-hidden border-b border-r border-zinc-800 px-2.5 py-1.5 font-medium ${
                        canServerPageAndSort ? 'cursor-pointer hover:bg-zinc-800/70' : 'cursor-default'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1 pr-1.5">
                        <span className="flex min-w-0 items-center gap-1">
                          <span className="truncate">{col.name}</span>
                          {!canEdit && <Lock className="h-2.5 w-2.5 shrink-0 text-zinc-600" />}
                        </span>
                        {sorted === 'asc' && <ArrowUp className="h-3 w-3 shrink-0 text-sky-400" />}
                        {sorted === 'desc' && <ArrowDown className="h-3 w-3 shrink-0 text-sky-400" />}
                      </div>
                      <div className="truncate text-[10px] font-normal text-zinc-500">{col.dataTypeName}</div>
                      <div
                        onMouseDown={(e) => startColumnResize(col.ordinal, e)}
                        onClick={(e) => e.stopPropagation()}
                        title="Drag to resize column"
                        className="absolute top-0 right-0 bottom-0 w-1.5 cursor-col-resize hover:bg-sky-500/60"
                      />
                    </div>
                  );
                })}
              </div>

              {/* Staged INSERT Rows (distinguishing omitted / DB default, explicit NULL, and typed value) */}
              {pendingInserts.map((ins) => (
                <div
                  key={ins.insertId}
                  role="row"
                  style={{ width: `${totalTableWidth}px` }}
                  className="flex border-b border-emerald-900/50 bg-emerald-950/30"
                >
                  <div
                    style={{ width: `${ROW_NUM_COL_WIDTH}px` }}
                    className="flex shrink-0 items-center justify-end gap-1 border-r border-zinc-800/80 px-2 py-1 text-[10px] text-emerald-400"
                  >
                    <span>NEW</span>
                    <button
                      onClick={() => {
                        removePendingInsertRow(ins.insertId);
                        setInsertErrors((prev) => {
                          const next = { ...prev };
                          for (const k of Object.keys(next)) {
                            if (k.startsWith(`${ins.insertId}::`)) delete next[k];
                          }
                          return next;
                        });
                      }}
                      className="rounded p-0.5 text-zinc-400 hover:bg-zinc-800 hover:text-red-400"
                      title="Remove staged insert row"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                  {currentSet.columns.map((col) => {
                    const colW = effectiveColumnWidths[col.ordinal] ?? 140;
                    const canEdit = editableColSet.has(col.name) && !isExecuting;
                    const draftKey = `${ins.insertId}::${col.name}`;
                    const hasExplicitVal = Object.prototype.hasOwnProperty.call(ins.values, col.name);
                    const isExplicitNull = hasExplicitVal && ins.values[col.name] === null;
                    const draftText =
                      draftKey in insertDrafts
                        ? insertDrafts[draftKey]
                        : hasExplicitVal && !isExplicitNull
                          ? String(ins.values[col.name])
                          : '';
                    const fieldErr = insertErrors[draftKey];
                    const isInsertJsonCol = isJsonColumnType(col.dataTypeName);
                    const showInsertJsonBtn = isInsertJsonCol || isJsonTextValue(draftText);

                    return (
                      <div
                        key={col.ordinal}
                        style={{ width: `${colW}px` }}
                        className="flex shrink-0 items-center overflow-hidden border-r border-zinc-800/60 px-1.5 py-0.5"
                      >
                        {canEdit ? (
                          <div className="flex w-full min-w-0 items-center gap-1">
                            <input
                              className={`w-full min-w-0 flex-1 rounded bg-zinc-950/80 px-1.5 py-0.5 text-xs outline-none ${
                                fieldErr
                                  ? 'text-red-300 ring-1 ring-red-500'
                                  : isExplicitNull
                                    ? 'italic text-amber-300'
                                    : 'text-emerald-200 focus:ring-1 focus:ring-emerald-500'
                              }`}
                              placeholder={isExplicitNull ? 'NULL' : `default (${col.dataTypeName})`}
                              value={isExplicitNull ? '' : draftText}
                              title={fieldErr ?? undefined}
                              onChange={(e) =>
                                handleInsertInputChange(ins.insertId, col.name, col.dataTypeName, e.target.value)
                              }
                            />
                            {showInsertJsonBtn && (
                              <button
                                type="button"
                                onClick={() =>
                                  setJsonModal({
                                    kind: 'insert',
                                    insertId: ins.insertId,
                                    colName: col.name,
                                    dataTypeName: col.dataTypeName,
                                    isJsonColumn: isInsertJsonCol,
                                    allowNull: col.allowDbNull,
                                    currentValue: isExplicitNull ? null : draftText,
                                  })
                                }
                                aria-label={`Edit JSON for new row ${col.name}`}
                                className="shrink-0 rounded bg-zinc-800 p-0.5 text-sky-300 hover:bg-zinc-700"
                                title="Open JSON editor"
                              >
                                <Braces className="h-3 w-3" />
                              </button>
                            )}
                            {col.allowDbNull && (
                              <button
                                type="button"
                                onClick={() => {
                                  setInsertErrors((prev) => {
                                    const next = { ...prev };
                                    delete next[draftKey];
                                    return next;
                                  });
                                  setInsertDrafts((prev) => {
                                    const next = { ...prev };
                                    delete next[draftKey];
                                    return next;
                                  });
                                  if (isExplicitNull) {
                                    unsetPendingInsertCell(ins.insertId, col.name);
                                  } else {
                                    updatePendingInsertCell(ins.insertId, col.name, null);
                                  }
                                }}
                                className={`shrink-0 rounded px-1 py-0.5 text-[9px] ${
                                  isExplicitNull
                                    ? 'bg-amber-600/40 text-amber-200'
                                    : 'bg-zinc-800 text-zinc-400 hover:bg-zinc-700 hover:text-zinc-200'
                                }`}
                                title={isExplicitNull ? 'Click to omit (use DB default)' : 'Click to bind SQL NULL'}
                              >
                                NULL
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className="px-1 text-[10px] italic text-zinc-500">auto</span>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}

              {/* Virtualized Data Rows (GPU-composited translateY, zero spacer rows) */}
              <div
                role="rowgroup"
                style={{ height: `${rowVirtualizer.getTotalSize()}px`, width: `${totalTableWidth}px` }}
                className="relative"
              >
                {rowVirtualizer.getVirtualItems().map((vRow) => {
                  const { row, originalIndex } = displayedRows[vRow.index];
                  const isDeleted = pendingDeletes.includes(originalIndex);

                  return (
                    <div
                      key={vRow.key}
                      role="row"
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: `${totalTableWidth}px`,
                        height: `${ROW_HEIGHT}px`,
                        transform: `translateY(${vRow.start}px)`,
                      }}
                      className={`group flex border-b border-zinc-900 ${
                        isDeleted ? 'bg-red-950/35 text-red-300 line-through opacity-75' : 'hover:bg-zinc-900/60'
                      }`}
                    >
                      <div
                        style={{ width: `${ROW_NUM_COL_WIDTH}px` }}
                        className="flex shrink-0 items-center justify-end gap-1 border-r border-zinc-800/80 px-2 text-[10px] text-zinc-500"
                      >
                        {currentSet.editability.editable && !isExecuting && (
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
                        <span>
                          {canServerPageAndSort && !gridFilter
                            ? (currentPage - 1) * currentPageSize + vRow.index + 1
                            : vRow.index + 1}
                        </span>
                      </div>

                      {currentSet.columns.map((col) => {
                        const colW = effectiveColumnWidths[col.ordinal] ?? 140;
                        const key = `${originalIndex}::${col.name}`;
                        const staged = pendingEdits[key];
                        const rawVal = staged ? staged.newValue : row[col.ordinal];
                        const isEditing = editingCell?.row === originalIndex && editingCell?.col === col.name;
                        const canEdit =
                          currentSet.editability.editable &&
                          editableColSet.has(col.name) &&
                          !isDeleted &&
                          !isExecuting;

                        const temporalKind = getTemporalColumnKind(col.dataTypeName);
                        const isJsonCol = isJsonColumnType(col.dataTypeName);
                        const isJson = isJsonCell(col.dataTypeName, rawVal);

                        const openJsonModal = () => {
                          setJsonModal({
                            kind: 'row',
                            rowIndex: originalIndex,
                            colName: col.name,
                            dataTypeName: col.dataTypeName,
                            isJsonColumn: isJsonCol,
                            allowNull: col.allowDbNull,
                            readOnly: !canEdit,
                            originalValue: row[col.ordinal],
                            currentValue: rawVal,
                          });
                        };

                        const openPopover = () => {
                          setPopoverEditor({
                            rowIndex: originalIndex,
                            colName: col.name,
                            dataTypeName: col.dataTypeName,
                            allowNull: col.allowDbNull,
                            originalValue: row[col.ordinal],
                            draft: rawVal === null || rawVal === undefined ? '' : String(rawVal),
                            isNull: rawVal === null || rawVal === undefined,
                            error: null,
                          });
                        };

                        return (
                          <div
                            key={col.ordinal}
                            role="cell"
                            tabIndex={-1}
                            style={{ width: `${colW}px` }}
                            onContextMenu={(event) => openCellContextMenu(event, col, row, rawVal, originalIndex, canEdit)}
                            onDoubleClick={() => {
                              if (isJson) {
                                setCellValidationError(null);
                                openJsonModal();
                                return;
                              }
                              if (!canEdit) return;
                              setCellValidationError(null);
                              setEditingCell({
                                row: originalIndex,
                                col: col.name,
                                dataTypeName: col.dataTypeName,
                                draft: rawVal === null || rawVal === undefined ? '' : String(rawVal),
                              });
                            }}
                            className={`group/cell relative flex shrink-0 items-center overflow-hidden border-r border-zinc-800/60 px-2.5 ${
                              staged && !isDeleted ? 'bg-amber-500/20 text-amber-200' : ''
                            } ${canEdit ? 'cursor-text' : isJson ? 'cursor-pointer text-zinc-400' : 'text-zinc-400'}`}
                          >
                            {isEditing ? (
                              <div className="flex w-full min-w-0 items-center gap-1">
                                <input
                                  autoFocus
                                  className="w-full min-w-0 flex-1 rounded bg-zinc-950 px-1 py-0 text-xs leading-5 text-zinc-100 ring-1 ring-sky-500 outline-none"
                                  value={editingCell.draft}
                                  onChange={(e) => setEditingCell({ ...editingCell, draft: e.target.value })}
                                  onBlur={() =>
                                    commitInlineEdit(
                                      originalIndex,
                                      col.name,
                                      col.dataTypeName,
                                      row[col.ordinal],
                                      editingCell.draft
                                    )
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      commitInlineEdit(
                                        originalIndex,
                                        col.name,
                                        col.dataTypeName,
                                        row[col.ordinal],
                                        editingCell.draft
                                      );
                                    } else if (e.key === 'Escape') {
                                      setCellValidationError(null);
                                      setEditingCell(null);
                                    }
                                  }}
                                />
                                {temporalKind && (
                                  <button
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      setEditingCell(null);
                                      setPopoverEditor({
                                        rowIndex: originalIndex,
                                        colName: col.name,
                                        dataTypeName: col.dataTypeName,
                                        allowNull: col.allowDbNull,
                                        originalValue: row[col.ordinal],
                                        draft: editingCell.draft,
                                        isNull: false,
                                        error: null,
                                      });
                                    }}
                                    className="shrink-0 rounded bg-zinc-800 p-0.5 text-sky-300 hover:bg-zinc-700"
                                    title="Open date/time picker"
                                  >
                                    <Calendar className="h-3 w-3" />
                                  </button>
                                )}
                                {col.allowDbNull && (
                                  <button
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      setCellValidationError(null);
                                      stageCellEdit(originalIndex, col.name, row[col.ordinal], null);
                                      setEditingCell(null);
                                    }}
                                    className="shrink-0 rounded bg-zinc-800 px-1 py-0.5 text-[9px] text-zinc-300 hover:bg-zinc-700"
                                    title="Set cell to NULL"
                                  >
                                    NULL
                                  </button>
                                )}
                              </div>
                            ) : (
                              <div className="flex w-full min-w-0 items-center justify-between gap-1">
                                <span className="min-w-0 flex-1 truncate">
                                  {rawVal === null || rawVal === undefined ? (
                                    <span className="italic text-zinc-600">NULL</span>
                                  ) : (
                                    String(rawVal)
                                  )}
                                </span>
                                {(relatedLinks?.get(col.ordinal) ?? [])
                                  .filter((link) => link.direction === 'outgoing')
                                  .map((link) => {
                                    const filters = relatedRowFilters(link, row, boundKind);
                                    return filters && (
                                      <button key={link.name} type="button" aria-label={`Open related ${link.table} row`}
                                        title={`Open related ${link.table} row · ${link.name}`}
                                        onClick={(event) => { event.stopPropagation(); followForeignKey(link.schema, link.table, filters); }}
                                        className="shrink-0 rounded p-0.5 text-sky-400 hover:bg-zinc-800 focus-visible:outline-2">
                                        <ExternalLink className="h-3 w-3" />
                                      </button>
                                    );
                                  })}
                                {isJson ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openJsonModal();
                                    }}
                                    aria-label={canEdit ? `View or edit JSON for ${col.name}` : `View JSON for ${col.name}`}
                                    className="shrink-0 rounded p-0.5 text-sky-400/75 opacity-70 hover:bg-zinc-800 hover:text-sky-300 hover:opacity-100 group-hover/cell:opacity-100"
                                    title={canEdit ? 'Open JSON viewer / editor' : 'Open JSON viewer'}
                                  >
                                    <Braces className="h-3 w-3" />
                                  </button>
                                ) : canEdit ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      openPopover();
                                    }}
                                    className="shrink-0 rounded p-0.5 text-zinc-500 opacity-0 hover:bg-zinc-800 hover:text-sky-300 group-hover/cell:opacity-100"
                                    title={temporalKind ? 'Open date/time picker' : 'Open multiline cell editor'}
                                  >
                                    {temporalKind ? (
                                      <Calendar className="h-2.5 w-2.5" />
                                    ) : (
                                      <Maximize2 className="h-2.5 w-2.5" />
                                    )}
                                  </button>
                                ) : null}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </>
      )}

      {cellMenu && (
        <ContextMenu anchor={cellMenu.anchor} items={cellMenu.items} close={() => setCellMenu(null)} />
      )}

      {/* Dedicated JSON Viewer & Editor Modal */}
      {jsonModal && (
        <JsonCellModal
          colName={jsonModal.colName}
          dataTypeName={jsonModal.dataTypeName}
          isJsonColumn={jsonModal.isJsonColumn}
          readOnly={jsonModal.kind === 'row' ? jsonModal.readOnly : false}
          allowNull={jsonModal.allowNull}
          initialValue={jsonModal.currentValue}
          saveLabel={jsonModal.kind === 'insert' ? 'Set Value' : 'Stage Value'}
          onClose={() => setJsonModal(null)}
          onSave={
            jsonModal.kind === 'row' && jsonModal.readOnly
              ? undefined
              : (nextValue) => {
                  if (jsonModal.kind === 'row') {
                    setCellValidationError(null);
                    stageCellEdit(jsonModal.rowIndex, jsonModal.colName, jsonModal.originalValue, nextValue);
                  } else {
                    const draftKey = `${jsonModal.insertId}::${jsonModal.colName}`;
                    setInsertErrors((prev) => {
                      const next = { ...prev };
                      delete next[draftKey];
                      return next;
                    });
                    if (nextValue === null) {
                      setInsertDrafts((prev) => {
                        const next = { ...prev };
                        delete next[draftKey];
                        return next;
                      });
                      updatePendingInsertCell(jsonModal.insertId, jsonModal.colName, null);
                    } else {
                      setInsertDrafts((prev) => ({ ...prev, [draftKey]: String(nextValue) }));
                      updatePendingInsertCell(jsonModal.insertId, jsonModal.colName, nextValue);
                    }
                  }
                }
          }
        />
      )}

      {/* Multiline / Explicit NULL Cell Popover Editor */}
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
              <span className="font-mono font-medium text-zinc-100">
                Edit Cell: {popoverEditor.colName} <span className="text-zinc-500">({popoverEditor.dataTypeName})</span>
              </span>
              <button onClick={() => setPopoverEditor(null)} className="text-zinc-400 hover:text-zinc-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-4">
              {(() => {
                const temporalKind = getTemporalColumnKind(popoverEditor.dataTypeName);
                if (temporalKind) {
                  return (
                    <DateTimePicker
                      kind={temporalKind}
                      value={popoverEditor.draft}
                      disabled={popoverEditor.isNull}
                      onChange={(nextVal) =>
                        setPopoverEditor({ ...popoverEditor, draft: nextVal, error: null })
                      }
                    />
                  );
                }
                return (
                  <textarea
                    autoFocus
                    rows={8}
                    disabled={popoverEditor.isNull}
                    className="w-full rounded border border-zinc-700 bg-zinc-900 p-2.5 font-mono text-xs text-zinc-100 outline-none focus:border-sky-500 disabled:opacity-40"
                    value={popoverEditor.draft}
                    onChange={(e) => setPopoverEditor({ ...popoverEditor, draft: e.target.value, error: null })}
                  />
                );
              })()}
              {popoverEditor.error && (
                <div className="rounded border border-red-900/60 bg-red-950/30 p-2 text-red-300">
                  {popoverEditor.error}
                </div>
              )}
              <div className="flex items-center justify-between">
                {popoverEditor.allowNull ? (
                  <label className="flex cursor-pointer items-center gap-2 text-zinc-300">
                    <input
                      type="checkbox"
                      checked={popoverEditor.isNull}
                      onChange={(e) =>
                        setPopoverEditor({ ...popoverEditor, isNull: e.target.checked, error: null })
                      }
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
                      if (popoverEditor.isNull) {
                        stageCellEdit(popoverEditor.rowIndex, popoverEditor.colName, popoverEditor.originalValue, null);
                        setPopoverEditor(null);
                        return;
                      }
                      const parsed = parseTypedCellValue(popoverEditor.draft, popoverEditor.dataTypeName);
                      if (!parsed.ok) {
                        setPopoverEditor({ ...popoverEditor, error: parsed.error });
                        return;
                      }
                      stageCellEdit(
                        popoverEditor.rowIndex,
                        popoverEditor.colName,
                        popoverEditor.originalValue,
                        parsed.value
                      );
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
