import { useMemo, useState } from 'react';
import { AlertCircle, CheckCircle2, ExternalLink, Play, RefreshCw, Search } from 'lucide-react';
import type { QueryRunItem } from '../api/types';
import { type QueryHistoryScope, useWorkspaceStore } from '../store/useWorkspaceStore';

export function QueryHistoryPanel({ queryRuns, scope }: { queryRuns: QueryRunItem[]; scope: QueryHistoryScope }) {
  const { projects, activeProjectId, setActiveHistoryScope, loadQueryRuns, openScratchTab, runActiveQuery, setStatusMessage } =
    useWorkspaceStore();
  const [filter, setFilter] = useState('');

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const connMap = useMemo(
    () => new Map((activeProject?.connections ?? []).map((c) => [c.id, c])),
    [activeProject]
  );

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return queryRuns;
    return queryRuns.filter((r) => {
      const conn = connMap.get(r.connectionId);
      return `${r.sqlText} ${conn?.name ?? ''} ${r.databaseName ?? ''} ${r.error ?? ''}`.toLowerCase().includes(q);
    });
  }, [queryRuns, filter, connMap]);

  const handleOpen = (run: QueryRunItem) => {
    openScratchTab({
      title: 'History Query',
      content: run.sqlText,
      connectionId: run.connectionId,
      database: run.databaseName ?? null,
    });
  };

  const handleRerun = (run: QueryRunItem) => {
    const conn = connMap.get(run.connectionId);
    const isMultiDb = conn?.kind === 'SqlServer' || conn?.kind === 'Postgres' || conn?.kind === 'MySql';

    // Guard legacy history entries that lack a recorded database on multi-DB engines
    if (isMultiDb && !run.databaseName) {
      openScratchTab({
        title: 'Review Target DB',
        content: run.sqlText,
        connectionId: run.connectionId,
        database: null,
      });
      setStatusMessage('Older history record has no recorded database — select the target database and press Run.');
      return;
    }

    openScratchTab({
      title: 'Re-run',
      content: run.sqlText,
      connectionId: run.connectionId,
      database: run.databaseName ?? null,
    });
    void runActiveQuery(run.sqlText, {
      connectionId: run.connectionId,
      database: run.databaseName ?? null,
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-900/40 px-3 py-1.5">
        <div role="group" aria-label="Query history scope" className="flex overflow-hidden rounded border border-zinc-700 text-[11px]">
          {(['tab', 'all'] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={scope === value}
              onClick={() => setActiveHistoryScope(value)}
              className={`px-2 py-1 ${scope === value ? 'bg-sky-500/15 text-sky-300' : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'}`}
            >
              {value === 'tab' ? 'This tab' : 'All tabs'}
            </button>
          ))}
        </div>
        <div className="flex min-w-36 max-w-72 flex-1 items-center gap-1.5 rounded border border-zinc-800 bg-zinc-950 px-2 py-1">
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
          className="ml-auto flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-700"
        >
          <RefreshCw className="h-3 w-3" />
          Refresh
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {filtered.length === 0 ? (
          <div className="p-6 text-center text-zinc-500">
            {filter.trim() ? 'No queries match this filter.' : scope === 'tab' ? 'No recent queries for this tab.' : 'No executed queries recorded yet.'}
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 bg-zinc-900 text-[11px] text-zinc-400">
              <tr>
                <th className="w-8 border-b border-zinc-800 px-2 py-1.5" />
                <th className="w-40 border-b border-zinc-800 px-2 py-1.5">Time</th>
                <th className="w-48 border-b border-zinc-800 px-2 py-1.5">Connection / DB</th>
                <th className="border-b border-zinc-800 px-2 py-1.5">SQL</th>
                <th className="w-20 border-b border-zinc-800 px-2 py-1.5 text-right">Rows</th>
                <th className="w-20 border-b border-zinc-800 px-2 py-1.5 text-right">Time</th>
                <th className="w-24 border-b border-zinc-800 px-2 py-1.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((run) => {
                const conn = connMap.get(run.connectionId);
                return (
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
                      <span>{conn?.name ?? run.connectionId}</span>
                      {run.databaseName && <span className="text-sky-400"> / {run.databaseName}</span>}
                    </td>
                    <td className="max-w-md truncate px-2 py-1.5 font-mono text-[11px] text-zinc-200" title={run.sqlText}>
                      {run.sqlText.replace(/\s+/g, ' ').trim()}
                    </td>
                    <td className="px-2 py-1.5 text-right font-mono text-[11px] text-zinc-400">{run.rowCount}</td>
                    <td className="px-2 py-1.5 text-right font-mono text-[11px] text-zinc-400">{run.durationMs} ms</td>
                    <td className="px-2 py-1.5 text-right">
                      <div className="flex justify-end gap-1">
                        <button
                          onClick={() => handleOpen(run)}
                          className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                          title="Open SQL in new tab (with recorded database)"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </button>
                        <button
                          onClick={() => handleRerun(run)}
                          className="rounded p-1 text-emerald-400 hover:bg-zinc-800 hover:text-emerald-300"
                          title="Re-run query against recorded database"
                        >
                          <Play className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
