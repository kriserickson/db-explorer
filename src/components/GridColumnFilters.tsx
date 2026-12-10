
import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import type { ResultColumnInfo, ResultFilter } from '../api/types';

const field = 'rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 outline-none focus:border-sky-500';

export function GridColumnFilters({ columns, applied, apply, close, busy }: {
  columns: ResultColumnInfo[];
  applied: ResultFilter[];
  apply: (filters: ResultFilter[]) => Promise<void>;
  close: () => void;
  busy: boolean;
}) {
  const newFilter = (): ResultFilter => ({ column: columns[0]?.name ?? '', operator: 'contains', value: '' });
  const [draft, setDraft] = useState<ResultFilter[]>(() => applied.length ? applied : [newFilter()]);
  const update = (index: number, patch: Partial<ResultFilter>) =>
    setDraft((filters) => filters.map((filter, i) => i === index ? { ...filter, ...patch } : filter));

  return (
    <form aria-label="Server filters" className="space-y-2 border-b border-zinc-800 bg-zinc-900 px-3 py-2"
      onSubmit={(event) => { event.preventDefault(); void apply(draft); }}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-semibold text-zinc-200">Server filters <span className="ml-2 font-normal text-zinc-400">Match all conditions before paging</span></span>
        <button type="button" aria-label="Close filters" className="text-zinc-400 hover:text-zinc-100" onClick={close}><X className="h-4 w-4" /></button>
      </div>
      <div className="max-h-36 space-y-1.5 overflow-auto">
        {draft.map((filter, index) => (
          <div key={index} className="flex flex-wrap items-center gap-2">
            <select aria-label={`Filter ${index + 1} column`} className={field} value={filter.column} disabled={busy}
              onChange={(event) => update(index, { column: event.target.value })}>
              {columns.map((column) => <option key={column.name} value={column.name}>{column.name}</option>)}
            </select>
            <select aria-label={`Filter ${index + 1} operator`} className={field} value={filter.operator} disabled={busy}
              onChange={(event) => update(index, { operator: event.target.value as ResultFilter['operator'] })}>
              <option value="contains">Contains</option><option value="equals">Equals</option>
              <option value="is-null">Is NULL</option><option value="is-not-null">Is not NULL</option>
            </select>
            {(filter.operator === 'equals' || filter.operator === 'contains') &&
              <input aria-label={`Filter ${index + 1} value`} placeholder="Value" className={field}
                value={filter.value ?? ''} disabled={busy} maxLength={2048}
                onChange={(event) => update(index, { value: event.target.value })} />}
            <button type="button" aria-label={`Remove filter ${index + 1}`} disabled={busy}
              onClick={() => setDraft((current) => current.filter((_, i) => i !== index))}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"><X className="h-3.5 w-3.5" /></button>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2 text-xs">
        <button type="button" disabled={busy || draft.length >= 8} onClick={() => setDraft((current) => [...current, newFilter()])}
          className="inline-flex items-center gap-1 rounded px-2 py-1 text-sky-300 hover:bg-zinc-800 disabled:opacity-40">
          <Plus className="h-3 w-3" /> Add condition
        </button>
        {applied.length > 0 && <button type="button" disabled={busy} onClick={() => void apply([])}
          className="rounded px-2 py-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40">Clear filters</button>}
        <button type="submit" disabled={busy || draft.some((filter) => !filter.column || (filter.operator === 'contains' && !filter.value))}
          className="ml-auto rounded bg-sky-600 px-2 py-1 font-semibold text-white hover:bg-sky-700 disabled:opacity-40">Apply filters</button>
      </div>
    </form>
  );
}