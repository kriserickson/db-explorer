import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type { SchemaTableInfo } from '../api/types';
import { retryWithAzureFirewall } from '../utils/azureFirewall';
import { DatabaseActionDialog, secondaryButton } from './DatabaseActionDialog';
import type { DatabaseTreeTarget } from './DatabaseTreeMenu';

const key = (schema: string, name: string) => JSON.stringify([schema, name]);
const displayName = (table: SchemaTableInfo) => `${table.schema}.${table.name}`;

export function ErDiagramDialog({ target, close }: { target: DatabaseTreeTarget; close: () => void }) {
  const [tables, setTables] = useState<SchemaTableInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState(target.object ? key(target.object.schema, target.object.name) : '');
  const [onlyRelated, setOnlyRelated] = useState(Boolean(target.object));
  const [error, setError] = useState('');
  const board = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const cards = useRef(new Map<string, HTMLElement>());
  const edges = useMemo(() => tables.flatMap((table) => {
    const groups = new Map<string, { from: string; to: string; label: string; columns: string[] }>();
    for (const fk of table.foreignKeys) {
      const to = key(fk.referencedSchema, fk.referencedTable);
      const id = JSON.stringify([fk.name, to]);
      const edge = groups.get(id) ?? { from: key(table.schema, table.name), to, label: fk.name, columns: [] };
      edge.columns.push(`${fk.columnName} → ${fk.referencedColumn}`);
      groups.set(id, edge);
    }
    return Array.from(groups.values());
  }), [tables]);
  const matches = useMemo(() => {
    const related = new Set([selected]);
    edges.forEach((edge) => {
      if (edge.from === selected) related.add(edge.to);
      if (edge.to === selected) related.add(edge.from);
    });
    const needle = filter.trim().toLowerCase();
    return tables.filter((table) => displayName(table).toLowerCase().includes(needle) &&
      (!onlyRelated || !selected || related.has(key(table.schema, table.name))));
  }, [tables, edges, filter, onlyRelated, selected]);
  const visible = useMemo(() => matches.slice(0, 80), [matches]);

  useEffect(() => {
    let current = true;
    void retryWithAzureFirewall(() => api.getSchema(target.projectId, target.connection.id, true, target.database))
      .then((schema) => { if (current) setTables(schema.objects.filter((table) => table.objectType === 'TABLE')); })
      .catch((failure) => { if (current) setError(failure instanceof Error ? failure.message : String(failure)); })
      .finally(() => { if (current) setLoaded(true); });
    return () => { current = false; };
  }, [target]);

  useLayoutEffect(() => {
    const area = board.current;
    const graph = canvas.current;
    if (!area || !graph) return;
    const draw = () => {
      const width = area.clientWidth;
      const height = area.clientHeight;
      const scale = Math.min(devicePixelRatio, 2);
      graph.width = width * scale;
      graph.height = height * scale;
      const ctx = graph.getContext('2d');
      if (!ctx) return;
      ctx.scale(scale, scale);
      const bounds = area.getBoundingClientRect();
      for (const edge of edges) {
        const from = cards.current.get(edge.from)?.getBoundingClientRect();
        const to = cards.current.get(edge.to)?.getBoundingClientRect();
        if (!from || !to) continue;
        const active = edge.from === selected || edge.to === selected;
        ctx.lineWidth = active ? 2 : 1;
        ctx.strokeStyle = active ? '#0ea5e9' : '#8290a6';
        ctx.beginPath();
        if (edge.from === edge.to) {
          const x = from.right - bounds.left;
          const y = from.top - bounds.top;
          ctx.moveTo(x, y + 26);
          ctx.bezierCurveTo(x + 22, y + 10, x + 22, y + 60, x, y + 47);
        } else {
          const forward = from.left < to.left;
          const x1 = (forward ? from.right : from.left) - bounds.left;
          const y1 = from.top - bounds.top + 28;
          const x2 = (forward ? to.left : to.right) - bounds.left;
          const y2 = to.top - bounds.top + 28;
          const gap = Math.max(22, Math.abs(x2 - x1) * .45);
          ctx.moveTo(x1, y1);
          const direction = forward ? 1 : -1;
          ctx.bezierCurveTo(x1 + direction * gap, y1, x2 - direction * gap, y2, x2, y2);
          ctx.moveTo(x2 - direction * 6, y2 - 3);
          ctx.lineTo(x2, y2);
          ctx.lineTo(x2 - direction * 6, y2 + 3);
        }
        ctx.stroke();
      }
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(area);
    return () => observer.disconnect();
  }, [visible, edges, selected, loaded, error]);

  const selectedTable = tables.find((table) => key(table.schema, table.name) === selected);
  const selectedEdges = edges.filter((edge) => edge.from === selected || edge.to === selected);
  const nameByKey = new Map(tables.map((table) => [key(table.schema, table.name), displayName(table)]));
  return (
    <DatabaseActionDialog id="er-diagram-title" title="ER Diagram" close={close} actions={
      <button type="button" className={secondaryButton} onClick={close}>Close</button>
    }>
      <div className="flex flex-wrap items-center gap-3">
        <input aria-label="Find tables" value={filter} onChange={(event) => setFilter(event.target.value)}
          placeholder="Find tables…" className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 outline-none focus:border-sky-500" />
        {selected && <label className="flex items-center gap-1.5"><input type="checkbox" checked={onlyRelated}
          onChange={(event) => setOnlyRelated(event.target.checked)} /> Selected table and relations</label>}
        {loaded && !error && <span className="text-zinc-400">{visible.length} of {matches.length} matching tables · {edges.length} relationships</span>}
      </div>
      {error && <p role="alert" className="text-red-400">{error}</p>}
      {!loaded && <p role="status" className="text-zinc-400">Loading relationships…</p>}
      {loaded && !error && <div className="max-h-[43vh] overflow-auto rounded border border-zinc-800 bg-zinc-950">
        <div ref={board} className="relative min-w-[650px]">
          <canvas ref={canvas} aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full" />
          <div className="relative grid grid-cols-3 items-start gap-x-12 gap-y-8 p-6">
            {visible.map((table) => {
              const id = key(table.schema, table.name);
              return <article key={id} ref={(node) => { if (node) cards.current.set(id, node); else cards.current.delete(id); }}
                className={`min-w-0 rounded border bg-zinc-900 shadow-md ${selected === id ? 'border-sky-500' : 'border-zinc-700'}`}>
                <button type="button" aria-pressed={id === selected} onClick={() => setSelected(id)}
                  className="w-full truncate border-b border-zinc-800 px-2 py-1.5 text-left font-semibold text-sky-300" title={displayName(table)}>
                  {displayName(table)}
                </button>
                <ul className="max-h-40 space-y-0.5 overflow-auto px-2 py-1.5 text-[11px] text-zinc-300">
                  {table.columns.map((column) => <li key={column.name} className="flex gap-1" title={`${column.name} · ${column.dataType}`}>
                    {column.isPrimaryKey && <span className="shrink-0 font-semibold text-amber-400">PK</span>}
                    {table.foreignKeys.some((fk) => fk.columnName === column.name) && <span className="shrink-0 font-semibold text-sky-400">FK</span>}
                    <span className="min-w-0 flex-1 truncate">{column.name}</span>
                    <span className="max-w-16 truncate text-zinc-500">{column.dataType}</span>
                  </li>)}
                </ul>
              </article>;
            })}
          </div>
        </div>
        {visible.length === 0 && <p className="p-3 text-zinc-400">No tables match.</p>}
      </div>}
      {selectedTable && <div className="space-y-1 text-zinc-300">
        <h3 className="font-semibold">{displayName(selectedTable)} relationships</h3>
        {selectedEdges.length ? <ul className="list-inside list-disc">{selectedEdges.map((edge, index) =>
          <li key={index} title={edge.label}>{nameByKey.get(edge.from) ?? edge.from} → {nameByKey.get(edge.to) ?? JSON.parse(edge.to).join('.')} · {edge.columns.join(', ')}</li>
        )}</ul> : <p className="text-zinc-400">No foreign keys in this diagram.</p>}
      </div>}
    </DatabaseActionDialog>
  );
}
