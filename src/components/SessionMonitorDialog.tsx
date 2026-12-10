import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { SessionMonitorResponse } from '../api/types';
import { retryWithAzureFirewall } from '../utils/azureFirewall';
import { ConnectionMarkers } from './ConnectionMarkers';
import { DatabaseActionDialog, secondaryButton } from './DatabaseActionDialog';
import type { DatabaseTreeTarget } from './DatabaseTreeMenu';

export function SessionMonitorDialog({ target, close }: { target: DatabaseTreeTarget; close: () => void }) {
  const [snapshot, setSnapshot] = useState<SessionMonitorResponse | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [auto, setAuto] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [blockedOnly, setBlockedOnly] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    let timer: number | undefined;
    const load = async () => {
      setBusy(true);
      setError('');
      try {
        const response = await retryWithAzureFirewall(() =>
          api.monitorSessions(target.projectId, target.connection.id, target.database, abort.signal));
        if (abort.signal.aborted) return;
        setSnapshot(response);
        setLastUpdated(new Date());
        if (auto) timer = window.setTimeout(() => void load(), 5000);
      } catch (failure) {
        if (!abort.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (!abort.signal.aborted) setBusy(false);
      }
    };
    void load();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [target, refresh, auto]);

  const rows = snapshot?.sessions.filter((session) => !blockedOnly || session.blockedBy) ?? [];
  return (
    <DatabaseActionDialog id="session-monitor-title" title="Sessions and Locks" close={close} actions={
      <>
        <button type="button" className={secondaryButton} disabled={busy} onClick={() => setRefresh((key) => key + 1)}>
          {busy ? 'Refreshing…' : 'Refresh'}
        </button>
        <button type="button" className={secondaryButton} onClick={close}>Close</button>
      </>
    }>
      <div className="flex flex-wrap items-center gap-3 text-zinc-300">
        <strong>{target.connection.name}</strong>
        <ConnectionMarkers connection={target.connection} />
        {snapshot && <span>{snapshot.scope} · {snapshot.sessions.length} sessions</span>}
        <label className="ml-auto flex items-center gap-1.5"><input type="checkbox" checked={blockedOnly}
          onChange={(event) => setBlockedOnly(event.target.checked)} /> Blocked only</label>
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={auto}
          onChange={(event) => setAuto(event.target.checked)} /> Refresh every 5 seconds</label>
      </div>
      {snapshot?.note && <p className="text-zinc-400">{snapshot.note}</p>}
      {lastUpdated && <p role="status" className="text-zinc-400">Updated {lastUpdated.toLocaleTimeString()}</p>}
      {error && <p role="alert" className="text-red-400">{error}</p>}
      {snapshot && <div className="overflow-auto rounded border border-zinc-800">
        <table className="w-full text-left">
          <thead className="bg-zinc-900 text-zinc-300"><tr>{['Session', 'User / DB', 'State', 'Seconds', 'Open TX', 'Wait', 'Blocked by', 'SQL'].map((column) =>
            <th scope="col" key={column} className="whitespace-nowrap px-2 py-2">{column}</th>)}</tr></thead>
          <tbody>{rows.map((session, index) => (
            <tr key={`${session.id}-${index}`} className={`border-t border-zinc-800 align-top ${session.blockedBy ? 'bg-amber-500/10' : ''}`}>
              <td className="max-w-24 truncate px-2 py-2 font-mono" title={session.id}>{session.id}</td>
              <td className="px-2 py-2">{[session.user, session.database].filter(Boolean).join(' / ') || '—'}</td>
              <td className="px-2 py-2">{session.state}</td>
              <td className="px-2 py-2">{session.seconds?.toFixed(1) ?? '—'}</td>
              <td className="px-2 py-2">{session.openTransactions ?? '—'}</td>
              <td className="px-2 py-2">{session.wait || '—'}</td>
              <td className="px-2 py-2 font-medium text-amber-400">{session.blockedBy || '—'}</td>
              <td className="max-w-48 break-words px-2 py-2 font-mono">
                {session.sql && <details><summary className="cursor-pointer text-sky-300">View SQL</summary>
                  <pre className="mt-1 whitespace-pre-wrap">{session.sql}</pre></details>}
              </td>
            </tr>
          ))}</tbody>
        </table>
        {rows.length === 0 && <p className="px-3 py-2 text-zinc-400">{blockedOnly ? 'No visible blocking waits.' : 'No active sessions visible in this snapshot.'}</p>}
      </div>}
    </DatabaseActionDialog>
  );
}