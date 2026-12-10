
import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { PlanNode, QueryPlanResponse } from '../api/types';
import { retryWithAzureFirewall } from '../utils/azureFirewall';
import { DatabaseActionDialog, secondaryButton } from './DatabaseActionDialog';

export interface QueryPlanTarget {
  projectId: string;
  connectionId: string;
  database: string | null;
  sql: string;
}

function PlanBranch({ node }: { node: PlanNode }) {
  return (
    <li>
      <details open>
        <summary className="cursor-pointer rounded border border-zinc-800 bg-zinc-900 px-3 py-2 hover:border-sky-500/50">
          <span className="ml-1 font-medium">{node.operation}</span>
          {node.estimatedRows != null && <span className="ml-2 text-[11px] text-zinc-400">{node.estimatedRows.toLocaleString()} est. rows</span>}
          {node.cost != null && <span className="ml-2 text-[11px] text-zinc-400">Cost {node.cost.toLocaleString(undefined, { maximumFractionDigits: 4 })}</span>}
          {node.detail && <span className="ml-3 break-words text-[11px] text-sky-300">{node.detail}</span>}
        </summary>
        {node.children.length > 0 && <ul className="ml-4 space-y-1 border-l border-sky-500/40 py-2 pl-3">
          {node.children.map((child, index) => <PlanBranch key={index} node={child} />)}
        </ul>}
      </details>
    </li>
  );
}

export function QueryPlanDialog({ target, close }: { target: QueryPlanTarget; close: () => void }) {
  const [plan, setPlan] = useState<QueryPlanResponse | null>(null);
  const [raw, setRaw] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    const abort = new AbortController();
    void retryWithAzureFirewall(() =>
      api.explainQuery(target.projectId, target.connectionId, target.database, target.sql, abort.signal)
    ).then((result) => { if (current) setPlan(result); })
      .catch((failure) => { if (current) setError(failure instanceof Error ? failure.message : String(failure)); });
    return () => { current = false; abort.abort(); };
  }, [target]);
  return (
    <DatabaseActionDialog id="query-plan-title" title="Estimated Query Plan" close={close} actions={
      <button type="button" className={secondaryButton} onClick={close}>Close</button>
    }>
      {error ? <p role="alert" className="text-red-400">{error}</p> : plan ? <>
        <div className="flex items-center justify-between gap-2">
          <p className="truncate font-mono text-zinc-400" title={target.sql}>{target.sql}</p>
          <button type="button" className={secondaryButton} onClick={() => setRaw((value) => !value)}>
            {raw ? 'Show visual plan' : 'Show raw plan'}
          </button>
        </div>
        {raw || plan.roots.length === 0 ? (
          <pre aria-label="Raw query plan" className="max-h-[52vh] overflow-auto rounded border border-zinc-800 bg-zinc-900 p-3">{plan.raw}</pre>
        ) : <ul aria-label="Plan operators" className="space-y-2">{plan.roots.map((node, index) =>
          <PlanBranch node={node} key={index} />)}</ul>}
      </> : <p role="status" className="text-zinc-400">Getting estimated plan…</p>}
    </DatabaseActionDialog>
  );
}