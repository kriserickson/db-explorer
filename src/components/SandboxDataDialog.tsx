
import { useState } from 'react';
import { api } from '../api/client';
import type { SandboxDataPreview, SandboxDataRequest } from '../api/types';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { retryWithAzureFirewall } from '../utils/azureFirewall';
import { ConnectionMarkers } from './ConnectionMarkers';
import { DatabaseActionDialog, actionButton, secondaryButton } from './DatabaseActionDialog';
import type { DatabaseTreeTarget } from './DatabaseTreeMenu';

const field = 'w-28 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-zinc-100 outline-none focus:border-sky-500';

export function SandboxDataDialog({ target, close }: { target: DatabaseTreeTarget; close: () => void }) {
  const table = target.object!;
  const [count, setCount] = useState('20');
  const [seed, setSeed] = useState(() => String(Math.floor(Math.random() * 2_000_000_000)));
  const [preview, setPreview] = useState<SandboxDataPreview | null>(null);
  const [status, setStatus] = useState<'preview' | 'insert' | null>(null);
  const [inserted, setInserted] = useState<number | null>(null);
  const [error, setError] = useState('');
  const valid = Number.isInteger(Number(count)) && Number(count) >= 1 && Number(count) <= 200 &&
    seed !== '' && Number.isInteger(Number(seed)) && Number(seed) >= 0 && Number(seed) <= 2_147_483_647;

  const request = (): SandboxDataRequest => ({
    database: target.database, schema: table.schema, table: table.name, count: Number(count), seed: Number(seed),
  });

  const generate = async () => {
    setPreview(null);
    setError('');
    setStatus('preview');
    try {
      const config = request();
      setPreview(await retryWithAzureFirewall(() => api.previewSandbox(target.projectId, target.connection.id, config)));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setStatus(null);
    }
  };

  const insert = async () => {
    if (!preview?.canInsert || status) return;
    setError('');
    setStatus('insert');
    try {
      const config = { ...request(), previewHash: preview.previewHash };
      const response = await retryWithAzureFirewall(() => api.insertSandbox(target.projectId, target.connection.id, config));
      setInserted(response.insertedRows);
      const workspace = useWorkspaceStore.getState();
      workspace.markDatabaseResultsStale(target.projectId, target.connection, target.database);
      workspace.setStatusMessage(`Inserted ${response.insertedRows} test rows into ${table.name}`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setStatus(null);
    }
  };

  return <DatabaseActionDialog id="sandbox-data-title" title="Generate Test Data" close={close} busy={status !== null} actions={
    <>
      <button type="button" className={secondaryButton} disabled={status !== null} onClick={close}>Close</button>
      {inserted === null && <>
        <button type="button" className={secondaryButton} disabled={!valid || Boolean(status)} onClick={() => void generate()}>
          {status === 'preview' ? 'Generating…' : 'Preview rows'}
        </button>
        <button type="button" className={actionButton} disabled={!preview?.canInsert || Boolean(status)} onClick={() => void insert()}>
          {status === 'insert' ? 'Inserting…' : `Insert ${preview?.count ?? Number(count)} test rows`}
        </button>
      </>}
    </>
  }>
    <div className="flex flex-wrap items-center gap-2 text-zinc-300">
      Destination <strong className="text-zinc-100">{target.connection.name}{target.database ? ` / ${target.database}` : ''} / {table.name}</strong>
      <ConnectionMarkers connection={target.connection} />
    </div>
    {inserted !== null ? <p role="status" className="text-emerald-400">Inserted {inserted} test rows into {table.name}.</p> : <>
      <div className="flex flex-wrap gap-3">
        <label className="grid gap-1">Rows
          <input className={field} type="number" min={1} max={200} value={count} disabled={status !== null}
            onChange={(event) => { setCount(event.target.value); setPreview(null); }} />
        </label>
        <label className="grid gap-1">Seed
          <input className={field} type="number" min={0} max={2_147_483_647} value={seed} disabled={status !== null}
            onChange={(event) => { setSeed(event.target.value); setPreview(null); }} />
        </label>
      </div>
      {preview && <>
        {preview.notes.length > 0 && <ul className="space-y-1 text-zinc-400">{preview.notes.map((note, index) => <li key={index}>{note}</li>)}</ul>}
        {preview.sample.length > 0 && <div className="overflow-auto rounded border border-zinc-800">
          <table aria-label="Generated row preview" className="w-full whitespace-nowrap text-left">
            <thead className="bg-zinc-900 text-zinc-300"><tr>{preview.columns.map((column) =>
              <th key={column} scope="col" className="px-2 py-1.5">{column}</th>)}</tr></thead>
            <tbody>{preview.sample.map((row, index) => <tr key={index} className="border-t border-zinc-800">
              {row.map((value, column) => <td className="max-w-48 truncate px-2 py-1.5" key={column}>{value ?? 'NULL'}</td>)}
            </tr>)}</tbody>
          </table>
        </div>}
        {preview.canInsert && <p role="status" className="text-zinc-400">{preview.count} rows ready. Database constraints are checked on insert.</p>}
      </>}
    </>}
    {error && <p role="alert" className="text-red-400">{error}</p>}
  </DatabaseActionDialog>;
}
