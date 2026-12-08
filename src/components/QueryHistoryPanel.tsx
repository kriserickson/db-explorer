import { useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, ExternalLink, Play, RefreshCw, Search } from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

export function QueryHistoryPanel() {
  const { projects, activeProjectId, queryRuns, loadQueryRuns, openScratchTab, runActiveQuery } =
    useWorkspaceStore();
  const [filter, setFilter] = useState('');

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const connNameMap = useMemo(
    () => new Map((activeProject?.connections ?? []).map((c) => [c.id, c.name])),
    [activeProject]
  );

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return queryRuns;
    return queryRuns.filter((r) =>
      `${r.sqlText} ${connNameMap.get(r.connectionId) ?? ''} ${r.error ?? ''}`.toLowerCase().includes(q)
    );
  }, [queryRuns, filter, connNameMap]);

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/40 px-3 py-1.5">
        <div className="flex w-72 items-center gap-1.5 rounded border border-zinc-800 bg-zinc-950 px-2 py-1">
          <Search className="h-3 w-3 text-zinc-500" />
          <input
            className="w-full bg-transparent text-[11px] text-zinc-200 outline-none placeholder:text-zinc-600"
            placeholder="Filter query execution history…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
        <button
          onClick={() => void loadQueryRuns()}
          className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-700"
        >
          <RefreshCw className="h-3 w-3" />
          Refresh
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {filtered.length === 0 ? (
          <div className="p-6 text-center text-zinc-500">No executed queries recorded yet.</div>
        ) : (
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 bg-zinc-900 text-[11px] text-zinc-400">
              <tr>
                <th className="w-8 border-b border-zinc-800 px-2 py-1.5" />
                <th className="w-40 border-b border-zinc-800 px-2 py-1.5">Time</th>
                <th className="w-40 border-b border-zinc-800 px-2 py-1.5">Connection</th>
                <th className="border-b border-zinc-800 px-2 py-1.5">SQL</th>
                <th className="w-20 border-b border-zinc-800 px-2 py-1.5 text-right">Rows</th>
                <th className="w-20 border-b border-zinc-800 px-2 py-1.5 text-right">Time</th>
                <th className="w-24 border-b border-zinc-800 px-2 py-1.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((run) => (
                <tr key={run.id} className="border-b border-zinc-900 hover:bg-zinc-900/60">
                  <td className="px-2 py-1.5">
                    {run.error ? (
                      <span title={run.error}>
                        <AlertCircle className="h-3.5 w-3.5 text-red-400" />
                      </span>
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                    )}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-[11px] text-zinc-400">
                    {new Date(run.startedAt).toLocaleString()}
                  </td>
                  <td className="truncate px-2 py-1.5 text-[11px] text-zinc-300">
                    {connNameMap.get(run.connectionId) ?? run.connectionId}
                  </td>
                  <td className="max-w-md truncate px-2 py-1.5 font-mono text-[11px] text-zinc-200" title={run.sqlText}>
                    {run.sqlText.replace(/\s+/g, ' ').trim()}
                  </td>
                  <td className="px-2 py-1.5 text-right font-mono text-[11px] text-zinc-400">{run.rowCount}</td>
                  <td className="px-2 py-1.5 text-right font-mono text-[11px] text-zinc-400">{run.durationMs} ms</td>
                  <td className="px-2 py-1.5 text-right">
                    <div className="flex justify-end gap-1">
                      <button
                        onClick={() =>
                          openScratchTab({
                            title: 'History Query',
                            content: run.sqlText,
                            connectionId: run.connectionId,
                          })
                        }
                        className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                        title="Open SQL in new tab"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={() => {
                          openScratchTab({
                            title: 'Re-run',
                            content: run.sqlText,
                            connectionId: run.connectionId,
                          });
                          void runActiveQuery(run.sqlText, { connectionId: run.connectionId });
                        }}
                        className="rounded p-1 text-emerald-400 hover:bg-zinc-800 hover:text-emerald-300"
                        title="Open & re-run query"
                      >
                        <Play className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
