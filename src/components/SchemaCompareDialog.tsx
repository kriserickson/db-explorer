
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { SchemaComparison, SchemaEndpoint } from '../api/types';
import { useWorkspaceStore, schemaCacheKey } from '../store/useWorkspaceStore';
import { retryWithAzureFirewall } from '../utils/azureFirewall';
import { getVisibleDatabases, isMultiDatabaseKind } from '../utils/databaseVisibility';
import { ConnectionMarkers } from './ConnectionMarkers';
import { DatabaseActionDialog, actionButton, secondaryButton } from './DatabaseActionDialog';
import type { DatabaseTreeTarget } from './DatabaseTreeMenu';
import { FlatSelect } from './FlatSelect';

export function SchemaCompareDialog({ source, close }: { source: DatabaseTreeTarget; close: () => void }) {
  const { projects, databasesByConn, loadDatabases, openScratchTab } = useWorkspaceStore();
  const connections = projects.find((project) => project.id === source.projectId)?.connections
    .filter((connection) => connection.kind === source.connection.kind) ?? [];
  const multiDatabase = isMultiDatabaseKind(source.connection.kind);
  const initial = connections.find((connection) => connection.id !== source.connection.id);
  const [targetId, setTargetId] = useState(initial?.id ?? (multiDatabase ? source.connection.id : ''));
  const [targetDatabase, setTargetDatabase] = useState(initial?.database ?? '');
  const [result, setResult] = useState<SchemaComparison | null>(null);
  const [selection, setSelection] = useState('migration');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const target = connections.find((connection) => connection.id === targetId);
  const databases = target && multiDatabase ? getVisibleDatabases(target, databasesByConn[targetId], targetDatabase) : [];
  const resolvedTargetDb = targetDatabase || target?.database || null;
  const selected = selection === 'migration' ? null : result?.differences[Number(selection)];

  useEffect(() => {
    if (multiDatabase && targetId && !databasesByConn[targetId]) void loadDatabases(targetId);
  }, [databasesByConn, loadDatabases, multiDatabase, targetId]);

  const compare = async () => {
    if (!target) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const desired: SchemaEndpoint = { connectionId: source.connection.id, database: source.database };
      const destination: SchemaEndpoint = { connectionId: target.id, database: resolvedTargetDb };
      setResult(await retryWithAzureFirewall(() => api.compareSchemas(source.projectId, desired, destination)));
      setSelection('migration');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const sameTarget = schemaCacheKey(targetId, resolvedTargetDb) ===
    schemaCacheKey(source.connection.id, source.database ?? source.connection.database);

  return (
    <DatabaseActionDialog id="schema-compare-title" title="Compare Schemas" close={close} busy={busy} actions={
      <>
        <button type="button" className={secondaryButton} onClick={close} disabled={busy}>Close</button>
        {result?.hasExecutableSql && target && (
          <button type="button" className={secondaryButton}
            title={target.readOnly ? 'Opens a preview on a read-only connection' : undefined}
            onClick={() => {
              openScratchTab({ projectId: source.projectId, title: 'Schema Migration Preview',
                content: result.migrationSql, connectionId: target.id, database: resolvedTargetDb, refreshSchemaAfterRun: true });
              close();
            }}>Open SQL Preview in Console</button>
        )}
        <button type="button" className={actionButton} onClick={() => void compare()} disabled={busy || !target || sameTarget}>
          {busy ? 'Comparing…' : 'Compare'}
        </button>
      </>
    }>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-2 rounded border border-zinc-800 bg-zinc-900/60 p-3">
          <div className="font-medium text-zinc-400">Source · desired schema</div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">{source.connection.name}{source.database ? ` / ${source.database}` : ''}</span>
            <ConnectionMarkers connection={source.connection} />
          </div>
        </div>
        <div className="space-y-2 rounded border border-zinc-800 bg-zinc-900/60 p-3">
          <div className="font-medium text-zinc-400">Target · database to review</div>
          <div className="flex flex-wrap items-center gap-2">
            <FlatSelect ariaLabel="Target connection" value={targetId} disabled={busy}
              options={connections.filter((connection) => multiDatabase || connection.id !== source.connection.id)
                .map((connection) => ({ value: connection.id, label: connection.name }))}
              onChange={(id) => {
                setTargetId(id);
                setTargetDatabase(connections.find((connection) => connection.id === id)?.database ?? '');
                setResult(null);
                setError('');
              }} />
            {multiDatabase && target && <FlatSelect ariaLabel="Target database" value={targetDatabase} disabled={busy}
              options={[{ value: '', label: 'Connection default' }, ...databases.map((db) => ({ label: db, value: db }))]}
              onChange={(db) => { setTargetDatabase(db); setResult(null); setError(''); }} />}
          </div>
          {target && <ConnectionMarkers connection={target} />}
        </div>
      </div>
      {!target && <p className="text-zinc-400">Add another connection for {source.connection.kind} to compare schemas.</p>}
      {error && <p role="alert" className="text-red-400">{error}</p>}
      {result && (
        <>
          <p role="status" className="text-zinc-300">{result.differences.length === 0
            ? 'The visible table and view definitions match.'
            : `${result.differences.length} schema differences found.`}</p>
          {result.differences.length > 0 && (
            <div className="grid gap-4 md:grid-cols-[13rem_1fr]">
              <div className="max-h-64 overflow-auto rounded border border-zinc-800">
                <button type="button" onClick={() => setSelection('migration')}
                  aria-pressed={selection === 'migration'} className="w-full px-3 py-2 text-left aria-pressed:bg-sky-500/15">Migration Preview</button>
                {result.differences.map((difference, index) => (
                  <button key={index} type="button" aria-pressed={selection === String(index)}
                    className="block w-full border-t border-zinc-800 px-3 py-2 text-left hover:bg-zinc-800 aria-pressed:bg-sky-500/15"
                    onClick={() => setSelection(String(index))}>
                    <span className="block break-all font-medium">{difference.name}</span>
                    <span className="text-[11px] text-zinc-400">{difference.kind}</span>
                  </button>
                ))}
              </div>
              {selected ? <div className="min-w-0 space-y-2">
                <ul className="list-inside list-disc text-zinc-300">{selected.details.map((detail) => <li key={detail}>{detail}</li>)}</ul>
                <div className="grid gap-2 sm:grid-cols-2">
                  {[['Source DDL', selected.sourceDdl], ['Target DDL', selected.targetDdl]].map(([label, sql]) => (
                    <label key={label} className="grid min-w-0 gap-1 text-zinc-300">
                      {label}
                      <textarea readOnly spellCheck={false} value={sql ?? ''} placeholder="Definition unavailable"
                        className="h-40 rounded border border-zinc-800 bg-zinc-900 p-2 font-mono text-zinc-100" />
                    </label>
                  ))}
                </div>
              </div> : <label className="grid min-w-0 gap-1 text-zinc-300">
                Migration SQL
                <textarea aria-label="Migration SQL" readOnly spellCheck={false} value={result.migrationSql}
                  className="h-52 rounded border border-zinc-800 bg-zinc-900 p-2 font-mono text-zinc-100" />
              </label>}
            </div>
          )}
        </>
      )}
    </DatabaseActionDialog>
  );
}