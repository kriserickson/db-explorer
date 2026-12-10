import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import type { DataCompareResponse, DataRowDiff, SchemaTableInfo } from '../api/types';
import { schemaCacheKey, useWorkspaceStore } from '../store/useWorkspaceStore';
import { retryWithAzureFirewall } from '../utils/azureFirewall';
import { getVisibleDatabases, isMultiDatabaseKind } from '../utils/databaseVisibility';
import { ConnectionMarkers } from './ConnectionMarkers';
import { DatabaseActionDialog, actionButton, secondaryButton } from './DatabaseActionDialog';
import type { DatabaseTreeTarget } from './DatabaseTreeMenu';
import { FlatSelect } from './FlatSelect';

type DiffFilter = 'all' | 'missing-in-target' | 'different' | 'only-in-target' | 'inconclusive' | 'sql';

function tableKey(obj: Pick<SchemaTableInfo, 'schema' | 'name'>): string {
  return `${obj.schema}::${obj.name}`;
}

function tableLabel(obj: Pick<SchemaTableInfo, 'schema' | 'name'>): string {
  return obj.schema && obj.schema !== 'main' && obj.schema !== 'default'
    ? `${obj.schema}.${obj.name}`
    : obj.name;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  return String(value);
}

export function DataCompareDialog({ source, close }: { source: DatabaseTreeTarget; close: () => void }) {
  const { projects, databasesByConn, schemas, loadDatabases, refreshSchema, openScratchTab } = useWorkspaceStore();
  const project = projects.find((p) => p.id === source.projectId);
  const connections = useMemo(() => project?.connections ?? [], [project]);

  const initialTargetConn =
    connections.find((c) => c.id !== source.connection.id && c.kind === source.connection.kind) ??
    connections.find((c) => c.id !== source.connection.id) ??
    source.connection;

  const [sourceTableKey, setSourceTableKey] = useState(source.object ? tableKey(source.object) : '');
  const [targetConnId, setTargetConnId] = useState(initialTargetConn.id);
  const [targetDatabase, setTargetDatabase] = useState(
    initialTargetConn.id === source.connection.id ? (source.database ?? initialTargetConn.database ?? '') : (initialTargetConn.database ?? '')
  );
  const [targetTableKey, setTargetTableKey] = useState('');
  const [selectedKeyCols, setSelectedKeyCols] = useState<string[]>([]);
  const [result, setResult] = useState<DataCompareResponse | null>(null);
  const [view, setView] = useState<DiffFilter>('all');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const targetConn = connections.find((c) => c.id === targetConnId) ?? null;
  const targetMultiDb = Boolean(targetConn && isMultiDatabaseKind(targetConn.kind));
  const targetDatabases =
    targetConn && targetMultiDb
      ? getVisibleDatabases(targetConn, databasesByConn[targetConn.id], targetDatabase)
      : [];
  const resolvedTargetDb = targetMultiDb ? (targetDatabase || targetConn?.database || null) : (targetConn?.database ?? null);
  const resolvedSourceDb = source.database ?? source.connection.database ?? null;

  const sourceSchema =
    schemas[schemaCacheKey(source.connection.id, resolvedSourceDb)] ??
    schemas[schemaCacheKey(source.connection.id, source.database)] ??
    schemas[schemaCacheKey(source.connection.id, null)];

  const targetSchema = targetConn
    ? (schemas[schemaCacheKey(targetConn.id, resolvedTargetDb)] ??
      schemas[schemaCacheKey(targetConn.id, null)])
    : undefined;

  useEffect(() => {
    void refreshSchema(source.connection.id, true, resolvedSourceDb);
  }, [refreshSchema, source.connection.id, resolvedSourceDb]);

  useEffect(() => {
    if (targetConn && targetMultiDb && !databasesByConn[targetConn.id]) {
      void loadDatabases(targetConn.id);
    }
  }, [targetConn, targetMultiDb, databasesByConn, loadDatabases]);

  useEffect(() => {
    if (targetConn) {
      void refreshSchema(targetConn.id, true, resolvedTargetDb);
    }
  }, [targetConn, refreshSchema, resolvedTargetDb]);

  const sourceTables = useMemo(
    () => (sourceSchema?.objects ?? []).filter((o) => o.objectType === 'TABLE' || o.objectType === 'VIEW'),
    [sourceSchema]
  );
  const targetTables = useMemo(
    () => (targetSchema?.objects ?? []).filter((o) => o.objectType === 'TABLE' || o.objectType === 'VIEW'),
    [targetSchema]
  );

  // Pick a default source table when opened from database node
  useEffect(() => {
    if (!sourceTableKey && sourceTables.length > 0) {
      setSourceTableKey(tableKey(sourceTables[0]));
    }
  }, [sourceTableKey, sourceTables]);

  const sourceTable = useMemo(
    () => sourceTables.find((t) => tableKey(t) === sourceTableKey) ?? source.object ?? null,
    [sourceTables, sourceTableKey, source.object]
  );

  const sameDatabase =
    targetConn?.id === source.connection.id &&
    (resolvedTargetDb ?? '').toLowerCase() === (resolvedSourceDb ?? '').toLowerCase();

  // Auto-select matching table name in target when switching target connection/db/source table
  useEffect(() => {
    if (!targetTables.length) {
      setTargetTableKey('');
      return;
    }
    const currentValid = targetTables.some(
      (t) => tableKey(t) === targetTableKey && (!sameDatabase || tableKey(t) !== sourceTableKey)
    );
    if (currentValid) return;

    const matchingName = sourceTable
      ? targetTables.find(
          (t) =>
            t.name.toLowerCase() === sourceTable.name.toLowerCase() &&
            (!sameDatabase || tableKey(t) !== sourceTableKey)
        )
      : undefined;
    const fallback = targetTables.find((t) => !sameDatabase || tableKey(t) !== sourceTableKey);
    setTargetTableKey(matchingName ? tableKey(matchingName) : fallback ? tableKey(fallback) : '');
  }, [targetTables, targetTableKey, sourceTable, sameDatabase, sourceTableKey]);

  const targetTable = useMemo(
    () => targetTables.find((t) => tableKey(t) === targetTableKey) ?? null,
    [targetTables, targetTableKey]
  );

  const commonColumns = useMemo(() => {
    if (!sourceTable || !targetTable) return [];
    const targetColSet = new Set(targetTable.columns.map((c) => c.name.toLowerCase()));
    return sourceTable.columns.filter((c) => targetColSet.has(c.name.toLowerCase()));
  }, [sourceTable, targetTable]);

  // Reset default key columns whenever source/target table changes
  useEffect(() => {
    if (!commonColumns.length) {
      setSelectedKeyCols([]);
      return;
    }
    const pks = commonColumns.filter((c) => c.isPrimaryKey).map((c) => c.name);
    if (pks.length > 0) {
      setSelectedKeyCols(pks);
    } else {
      setSelectedKeyCols([commonColumns[0].name]);
    }
    setResult(null);
    setError('');
  }, [sourceTableKey, targetTableKey, targetConnId, resolvedTargetDb, commonColumns]);

  const toggleKeyColumn = (colName: string) => {
    setSelectedKeyCols((current) =>
      current.includes(colName) ? current.filter((c) => c !== colName) : [...current, colName]
    );
    setResult(null);
  };

  const sameTable =
    Boolean(sourceTable && targetTable) &&
    sameDatabase &&
    tableKey(sourceTable!) === tableKey(targetTable!);

  const compare = async () => {
    if (!sourceTable || !targetConn || !targetTable || selectedKeyCols.length === 0) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const response = await retryWithAzureFirewall(() =>
        api.compareData(source.projectId, {
          source: {
            connectionId: source.connection.id,
            database: resolvedSourceDb,
            schema: sourceTable.schema,
            table: sourceTable.name,
          },
          target: {
            connectionId: targetConn.id,
            database: resolvedTargetDb,
            schema: targetTable.schema,
            table: targetTable.name,
          },
          keyColumns: selectedKeyCols,
        })
      );
      setResult(response);
      setView('all');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const visibleDiffs: DataRowDiff[] = useMemo(() => {
    if (!result) return [];
    if (view === 'all') return result.differences;
    if (view === 'sql') return [];
    return result.differences.filter((d) => d.kind === view);
  }, [result, view]);

  const displayColumns = useMemo(() => {
    if (!result) return [];
    return [...result.keyColumns, ...result.comparedColumns];
  }, [result]);

  return (
    <DatabaseActionDialog
      id="data-compare-title"
      title="Compare Data"
      close={close}
      busy={busy}
      actions={
        <>
          <button type="button" className={secondaryButton} onClick={close} disabled={busy}>
            Close
          </button>
          {result?.hasExecutableSql && targetConn && (
            <button
              type="button"
              className={secondaryButton}
              title={targetConn.readOnly ? 'Opens a preview on a read-only connection' : undefined}
              onClick={() => {
                openScratchTab({
                  projectId: source.projectId,
                  title: `Data Sync · ${targetTable?.name ?? 'target'}`,
                  content: result.syncSql,
                  connectionId: targetConn.id,
                  database: resolvedTargetDb,
                });
                close();
              }}
            >
              Open Sync SQL in Console
            </button>
          )}
          <button
            type="button"
            className={actionButton}
            onClick={() => void compare()}
            disabled={busy || !sourceTable || !targetConn || !targetTable || sameTable || selectedKeyCols.length === 0}
          >
            {busy ? 'Comparing…' : 'Compare Data'}
          </button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-2 rounded border border-zinc-800 bg-zinc-900/60 p-3">
          <div className="font-medium text-zinc-400">Source · reference rows</div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">
              {source.connection.name}
              {source.database ? ` / ${source.database}` : ''}
            </span>
            <ConnectionMarkers connection={source.connection} />
          </div>
          <FlatSelect
            ariaLabel="Source table"
            value={sourceTableKey}
            disabled={busy || sourceTables.length === 0}
            options={sourceTables.map((t) => ({ value: tableKey(t), label: tableLabel(t) }))}
            onChange={(val) => {
              setSourceTableKey(val);
              setResult(null);
              setError('');
            }}
          />
        </div>

        <div className="space-y-2 rounded border border-zinc-800 bg-zinc-900/60 p-3">
          <div className="font-medium text-zinc-400">Target · table to verify</div>
          <div className="flex flex-wrap items-center gap-2">
            <FlatSelect
              ariaLabel="Target connection"
              value={targetConnId}
              disabled={busy}
              options={connections.map((c) => ({ value: c.id, label: c.name }))}
              onChange={(id) => {
                const next = connections.find((c) => c.id === id);
                setTargetConnId(id);
                setTargetDatabase(next?.database ?? '');
                setTargetTableKey('');
                setResult(null);
                setError('');
              }}
            />
            {targetMultiDb && targetConn && (
              <FlatSelect
                ariaLabel="Target database"
                value={targetDatabase}
                disabled={busy}
                options={[
                  { value: '', label: 'Connection default' },
                  ...targetDatabases.map((db) => ({ value: db, label: db })),
                ]}
                onChange={(db) => {
                  setTargetDatabase(db);
                  setTargetTableKey('');
                  setResult(null);
                  setError('');
                }}
              />
            )}
          </div>
          {targetConn && <ConnectionMarkers connection={targetConn} />}
          <FlatSelect
            ariaLabel="Target table"
            value={targetTableKey}
            disabled={busy || targetTables.length === 0}
            options={targetTables.map((t) => ({ value: tableKey(t), label: tableLabel(t) }))}
            onChange={(val) => {
              setTargetTableKey(val);
              setResult(null);
              setError('');
            }}
          />
        </div>
      </div>

      {commonColumns.length > 0 && (
        <div className="space-y-1.5 rounded border border-zinc-800 bg-zinc-900/40 p-2.5">
          <div className="flex items-center justify-between text-[11px] text-zinc-400">
            <span>Match rows by key column(s):</span>
            {selectedKeyCols.length === 0 && (
              <span className="text-amber-300">Choose at least one key column</span>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Match key columns">
            {commonColumns.map((col) => {
              const active = selectedKeyCols.includes(col.name);
              return (
                <button
                  key={col.name}
                  type="button"
                  aria-pressed={active}
                  disabled={busy}
                  onClick={() => toggleKeyColumn(col.name)}
                  className={`rounded border px-2 py-0.5 text-[11px] transition ${
                    active
                      ? 'border-sky-500 bg-sky-500/20 font-medium text-sky-200'
                      : 'border-zinc-700 bg-zinc-900 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200'
                  }`}
                >
                  {col.name}
                  {col.isPrimaryKey ? ' · PK' : ''}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="text-red-400">
          {error}
        </p>
      )}

      {result && (
        <div className="space-y-3">
          <div role="status" className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-300">
              {result.matchingRowCount} identical
            </span>
            <span className="rounded bg-sky-500/15 px-2 py-0.5 text-sky-300">
              {result.missingInTargetCount} missing in target
            </span>
            <span className="rounded bg-amber-500/15 px-2 py-0.5 text-amber-300">
              {result.differentRowCount} changed
            </span>
            <span className="rounded bg-rose-500/15 px-2 py-0.5 text-rose-300">
              {result.onlyInTargetCount} only in target
            </span>
            {result.inconclusiveRowCount > 0 && (
              <span className="rounded bg-zinc-700/60 px-2 py-0.5 text-zinc-200">
                {result.inconclusiveRowCount} inconclusive
              </span>
            )}
            {(result.sourceTruncated || result.targetTruncated) && (
              <span className="text-amber-300">· Row limit reached (unmatched rows on the truncated side are inconclusive)</span>
            )}
            {(result.duplicateSourceKeys > 0 || result.duplicateTargetKeys > 0) && (
              <span className="text-amber-300">
                · Duplicate match keys detected ({result.duplicateSourceKeys} source / {result.duplicateTargetKeys} target) — Sync SQL blocked
              </span>
            )}
          </div>

          {(result.sourceOnlyColumns.length > 0 || result.targetOnlyColumns.length > 0) && (
            <p className="text-[11px] text-zinc-400">
              {result.sourceOnlyColumns.length > 0 && `Source-only columns: ${result.sourceOnlyColumns.join(', ')}. `}
              {result.targetOnlyColumns.length > 0 && `Target-only columns: ${result.targetOnlyColumns.join(', ')}.`}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-1 border-b border-zinc-800 pb-1.5">
            {(
              [
                ['all', `All diffs (${result.differences.length})`],
                ['missing-in-target', `Missing (${result.missingInTargetCount})`],
                ['different', `Changed (${result.differentRowCount})`],
                ['only-in-target', `Only in target (${result.onlyInTargetCount})`],
                ...(result.inconclusiveRowCount > 0
                  ? ([['inconclusive', `Inconclusive (${result.inconclusiveRowCount})`]] as const)
                  : []),
                ['sql', 'Sync SQL'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={view === key}
                onClick={() => setView(key)}
                className={`rounded px-2.5 py-1 text-[11px] ${
                  view === key ? 'bg-sky-500/20 font-medium text-sky-200' : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {view === 'sql' ? (
            <textarea
              aria-label="Data sync SQL"
              readOnly
              spellCheck={false}
              value={result.syncSql}
              className="h-56 w-full rounded border border-zinc-800 bg-zinc-900 p-2.5 font-mono text-[11px] text-zinc-100"
            />
          ) : visibleDiffs.length === 0 ? (
            <p className="rounded border border-zinc-800 bg-zinc-900/40 p-3 text-zinc-400">
              {result.differences.length === 0
                ? 'All compared rows match between source and target.'
                : 'No rows in this difference category.'}
            </p>
          ) : (
            <div className="max-h-64 overflow-auto rounded border border-zinc-800">
              <table aria-label="Data comparison differences" className="w-full border-collapse font-mono text-[11px]">
                <thead className="sticky top-0 bg-zinc-900 text-left text-zinc-300">
                  <tr>
                    <th className="border-b border-r border-zinc-800 px-2 py-1.5">Status</th>
                    {displayColumns.map((col) => (
                      <th key={col} className="border-b border-r border-zinc-800 px-2 py-1.5">
                        {col}
                        {result.keyColumns.includes(col) && (
                          <span className="ml-1 text-[9px] text-sky-400">KEY</span>
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {visibleDiffs.map((diff, idx) => {
                    const changedSet = new Set(diff.changedColumns);
                    const badge =
                      diff.kind === 'missing-in-target'
                        ? { text: 'Missing', cls: 'bg-sky-500/15 text-sky-300' }
                        : diff.kind === 'only-in-target'
                          ? { text: 'Target only', cls: 'bg-rose-500/15 text-rose-300' }
                          : diff.kind === 'inconclusive'
                            ? { text: 'Inconclusive', cls: 'bg-zinc-700/60 text-zinc-200' }
                            : { text: 'Changed', cls: 'bg-amber-500/15 text-amber-300' };
                    return (
                      <tr key={idx} className="border-b border-zinc-900 hover:bg-zinc-900/50">
                        <td className="border-r border-zinc-800 px-2 py-1">
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-sans font-medium ${badge.cls}`}>
                            {badge.text}
                          </span>
                        </td>
                        {displayColumns.map((col) => {
                          if (diff.kind === 'different' && changedSet.has(col)) {
                            return (
                              <td
                                key={col}
                                className="border-r border-zinc-800 bg-amber-500/10 px-2 py-1 text-amber-200"
                              >
                                <span className="text-emerald-300">{formatCellValue(diff.sourceValues?.[col])}</span>
                                <span className="mx-1 text-zinc-500">→</span>
                                <span className="text-rose-300">{formatCellValue(diff.targetValues?.[col])}</span>
                              </td>
                            );
                          }
                          const val =
                            diff.kind === 'only-in-target' || (diff.kind === 'inconclusive' && !diff.sourceValues)
                              ? diff.targetValues?.[col]
                              : diff.sourceValues?.[col];
                          return (
                            <td key={col} className="border-r border-zinc-800 px-2 py-1 text-zinc-300">
                              {val === null || val === undefined ? (
                                <span className="italic text-zinc-600">NULL</span>
                              ) : (
                                String(val)
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </DatabaseActionDialog>
  );
}
