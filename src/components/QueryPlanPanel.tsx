import { useMemo, useState } from 'react';
import { Code2, Database, ListTree, RefreshCw, X } from 'lucide-react';
import type { PlanNode } from '../api/types';
import type { TabExplainPlan } from '../store/useWorkspaceStore';

interface PlanSummary {
  totalSteps: number;
  scans: number;
  indexSteps: number;
  joins: number;
  topCost: number | null;
}

function classifyNode(node: PlanNode): 'index' | 'scan' | 'join' | 'other' {
  const text = `${node.operation} ${node.detail ?? ''}`;
  if (/\b(index|seek|search\b.*\busing\b|covering index|primary key|eq_ref|ref\b|const\b)\b/i.test(text)) {
    return 'index';
  }
  if (/\b(join|nested loop|hash match|merge join)\b/i.test(text)) {
    return 'join';
  }
  if (/\b(scan|table access · all|natural)\b/i.test(text)) {
    return 'scan';
  }
  return 'other';
}

function summarizePlan(roots: PlanNode[]): PlanSummary {
  let totalSteps = 0;
  let scans = 0;
  let indexSteps = 0;
  let joins = 0;
  let topCost: number | null = null;

  const visit = (node: PlanNode) => {
    totalSteps += 1;
    const kind = classifyNode(node);
    if (kind === 'scan') scans += 1;
    else if (kind === 'index') indexSteps += 1;
    else if (kind === 'join') joins += 1;
    for (const child of node.children) visit(child);
  };

  for (const root of roots) {
    if (root.cost != null) {
      topCost = topCost == null ? root.cost : topCost + root.cost;
    }
    visit(root);
  }
  return { totalSteps, scans, indexSteps, joins, topCost };
}

function PlanBranch({ node }: { node: PlanNode }) {
  const kind = classifyNode(node);
  const badge =
    kind === 'scan'
      ? { label: 'Scan', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' }
      : kind === 'index'
        ? { label: 'Index', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' }
        : kind === 'join'
          ? { label: 'Join', cls: 'bg-sky-500/15 text-sky-300 border-sky-500/30' }
          : null;

  return (
    <li>
      <details open>
        <summary className="cursor-pointer rounded border border-zinc-800 bg-zinc-900 px-3 py-1.5 hover:border-sky-500/50">
          {badge && (
            <span className={`mr-2 inline-block rounded border px-1.5 py-0 text-[10px] font-medium ${badge.cls}`}>
              {badge.label}
            </span>
          )}
          <span className="font-medium text-zinc-100">{node.operation}</span>
          {node.estimatedRows != null && (
            <span className="ml-2 text-[11px] text-zinc-400">
              {node.estimatedRows.toLocaleString()} est. rows
            </span>
          )}
          {node.cost != null && (
            <span className="ml-2 text-[11px] text-zinc-400">
              Cost {node.cost.toLocaleString(undefined, { maximumFractionDigits: 4 })}
            </span>
          )}
          {node.detail && <span className="ml-3 break-words text-[11px] text-sky-300">{node.detail}</span>}
        </summary>
        {node.children.length > 0 && (
          <ul className="ml-4 space-y-1 border-l border-sky-500/40 py-1.5 pl-3">
            {node.children.map((child, index) => (
              <PlanBranch key={index} node={child} />
            ))}
          </ul>
        )}
      </details>
    </li>
  );
}

export function QueryPlanPanel({
  explainPlan,
  originLabel,
  targetDiffersFromEditor = false,
  onRerun,
  onClear,
}: {
  explainPlan: TabExplainPlan | null;
  originLabel?: string | null;
  targetDiffersFromEditor?: boolean;
  onRerun: (sql: string) => void;
  onClear: () => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const summary = useMemo(
    () => (explainPlan?.plan ? summarizePlan(explainPlan.plan.roots) : null),
    [explainPlan?.plan]
  );

  if (!explainPlan) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-zinc-500">
        <ListTree className="h-5 w-5 text-zinc-600" />
        <p>Click <span className="font-medium text-zinc-300">Explain</span> in the SQL toolbar to view the estimated execution plan without running the query.</p>
      </div>
    );
  }

  return (
    <section aria-label="Explain Plan" className="flex min-h-0 flex-1 flex-col text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/60 px-3 py-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {originLabel && (
            <span
              aria-label="Plan database origin"
              title={
                targetDiffersFromEditor
                  ? `This plan was generated on ${originLabel}, which differs from the currently selected editor target. Click Refresh to re-explain on the active target.`
                  : `Generated on ${originLabel}`
              }
              className={`flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${
                targetDiffersFromEditor
                  ? 'border border-amber-500/40 bg-amber-500/15 text-amber-300'
                  : 'bg-zinc-800 text-zinc-300'
              }`}
            >
              <Database className="h-3 w-3 shrink-0" />
              {targetDiffersFromEditor ? `Plan from: ${originLabel} (target changed)` : originLabel}
            </span>
          )}
          <span className="max-w-md truncate font-mono text-[11px] text-zinc-300" title={explainPlan.sql}>
            {explainPlan.sql}
          </span>
          {summary && (
            <>
              <span className="rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300">
                {summary.totalSteps} step{summary.totalSteps === 1 ? '' : 's'}
              </span>
              {summary.indexSteps > 0 && (
                <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-300">
                  {summary.indexSteps} index
                </span>
              )}
              {summary.scans > 0 && (
                <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-300">
                  {summary.scans} scan{summary.scans === 1 ? '' : 's'}
                </span>
              )}
              {summary.joins > 0 && (
                <span className="rounded bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300">
                  {summary.joins} join{summary.joins === 1 ? '' : 's'}
                </span>
              )}
              {summary.topCost != null && (
                <span className="rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">
                  Est. cost {summary.topCost.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                </span>
              )}
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {explainPlan.plan && (
            <button
              type="button"
              onClick={() => setShowRaw((v) => !v)}
              className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800/80 px-2 py-0.5 text-[11px] text-zinc-200 hover:bg-zinc-700"
            >
              <Code2 className="h-3 w-3" />
              {showRaw ? 'Visual plan' : 'Raw plan'}
            </button>
          )}
          <button
            type="button"
            disabled={explainPlan.loading}
            onClick={() => onRerun(explainPlan.sql)}
            className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800/80 px-2 py-0.5 text-[11px] text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
            title="Re-run estimated explain plan"
          >
            <RefreshCw className={`h-3 w-3 ${explainPlan.loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={onClear}
            aria-label="Clear explain plan"
            title="Clear explain plan"
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3">
        {explainPlan.loading ? (
          <p role="status" className="text-zinc-400">Getting estimated plan…</p>
        ) : explainPlan.error ? (
          <pre role="alert" className="whitespace-pre-wrap rounded border border-red-900/60 bg-red-950/30 p-3 font-mono text-red-300">
            {explainPlan.error}
          </pre>
        ) : explainPlan.plan ? (
          showRaw || explainPlan.plan.roots.length === 0 ? (
            <pre aria-label="Raw query plan" className="overflow-auto rounded border border-zinc-800 bg-zinc-900 p-3 font-mono text-[11px] text-zinc-200">
              {explainPlan.plan.raw}
            </pre>
          ) : (
            <ul aria-label="Plan operators" className="space-y-1.5">
              {explainPlan.plan.roots.map((node, index) => (
                <PlanBranch key={index} node={node} />
              ))}
            </ul>
          )
        ) : null}
      </div>
    </section>
  );
}
