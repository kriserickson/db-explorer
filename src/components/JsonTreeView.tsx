import { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy, Search } from 'lucide-react';
import { formatJsonPath } from '../utils/jsonCell';

interface JsonTreeViewProps {
  value: unknown;
  onCopyFeedback?: (message: string) => void;
}

const DEFAULT_EXPAND_DEPTH = 3;

function nodeMatchesQuery(key: string | number | null, value: unknown, query: string): boolean {
  if (!query) return true;
  if (key !== null && String(key).toLowerCase().includes(query)) return true;
  if (value === null) return 'null'.includes(query);
  if (typeof value !== 'object') {
    return String(value).toLowerCase().includes(query);
  }
  if (Array.isArray(value)) {
    return value.some((item, idx) => nodeMatchesQuery(idx, item, query));
  }
  return Object.entries(value as Record<string, unknown>).some(([k, v]) => nodeMatchesQuery(k, v, query));
}

function formatCopyValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null) return 'null';
  if (typeof value === 'object') return JSON.stringify(value, null, 2);
  return String(value);
}

interface TreeNodeProps {
  label: string | number | null;
  value: unknown;
  path: (string | number)[];
  depth: number;
  query: string;
  expandGeneration: { mode: 'default' | 'all' | 'none'; seq: number };
  copiedKey: string | null;
  onCopy: (id: string, text: string, feedback: string) => void;
}

function JsonTreeNode({
  label,
  value,
  path,
  depth,
  query,
  expandGeneration,
  copiedKey,
  onCopy,
}: TreeNodeProps) {
  const isArray = Array.isArray(value);
  const isObject = value !== null && typeof value === 'object' && !isArray;
  const isContainer = isArray || isObject;

  const entries = useMemo(() => {
    if (isArray) return (value as unknown[]).map((v, i) => [i, v] as [number, unknown]);
    if (isObject) return Object.entries(value as Record<string, unknown>);
    return [] as [string | number, unknown][];
  }, [isArray, isObject, value]);

  const isEmpty = entries.length === 0;
  const defaultOpen =
    expandGeneration.mode === 'all'
      ? true
      : expandGeneration.mode === 'none'
        ? depth === 0
        : depth < DEFAULT_EXPAND_DEPTH;

  const [override, setOverride] = useState<{ seq: number; open: boolean } | null>(null);
  const isOpen = query
    ? true
    : override && override.seq === expandGeneration.seq
      ? override.open
      : defaultOpen;

  const jsonPath = useMemo(() => formatJsonPath(path), [path]);
  const visibleEntries = useMemo(() => {
    if (!query || !isContainer) return entries;
    // If this node's own key matches the query, show all its children so the user can inspect it
    if (label !== null && String(label).toLowerCase().includes(query)) return entries;
    return entries.filter(([k, v]) => nodeMatchesQuery(k, v, query));
  }, [entries, isContainer, label, query]);

  const keyMatches = Boolean(query && label !== null && String(label).toLowerCase().includes(query));
  const primitiveMatches = Boolean(
    query && !isContainer && (value === null ? 'null' : String(value)).toLowerCase().includes(query)
  );

  const renderPrimitive = () => {
    if (value === null) {
      return <span className={`italic text-zinc-500 ${primitiveMatches ? 'rounded bg-amber-500/25 px-0.5' : ''}`}>null</span>;
    }
    if (typeof value === 'string') {
      return (
        <span className={`break-all text-emerald-300 ${primitiveMatches ? 'rounded bg-amber-500/25 px-0.5' : ''}`}>
          {JSON.stringify(value)}
        </span>
      );
    }
    if (typeof value === 'number') {
      return <span className={`text-amber-300 ${primitiveMatches ? 'rounded bg-amber-500/25 px-0.5' : ''}`}>{String(value)}</span>;
    }
    if (typeof value === 'boolean') {
      return <span className={`text-violet-300 ${primitiveMatches ? 'rounded bg-amber-500/25 px-0.5' : ''}`}>{String(value)}</span>;
    }
    return <span className="text-zinc-300">{String(value)}</span>;
  };

  const openBracket = isArray ? '[' : '{';
  const closeBracket = isArray ? ']' : '}';
  const countLabel = isArray
    ? `${entries.length} ${entries.length === 1 ? 'item' : 'items'}`
    : `${entries.length} ${entries.length === 1 ? 'key' : 'keys'}`;

  return (
    <div className="font-mono text-xs leading-5">
      <div
        className="group/node flex items-start gap-1 rounded px-1.5 py-0.5 hover:bg-zinc-900/80"
        style={{ paddingLeft: `${depth * 16 + 6}px` }}
      >
        {isContainer && !isEmpty ? (
          <button
            type="button"
            onClick={() => setOverride({ seq: expandGeneration.seq, open: !isOpen })}
            className="mt-0.5 shrink-0 rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
            aria-label={isOpen ? `Collapse ${jsonPath}` : `Expand ${jsonPath}`}
          >
            {isOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          </button>
        ) : (
          <span className="inline-block w-4 shrink-0" />
        )}

        <div className="min-w-0 flex-1">
          {label !== null && (
            <>
              <span
                className={`${
                  typeof label === 'number' ? 'text-zinc-500' : 'text-sky-300'
                } ${keyMatches ? 'rounded bg-amber-500/25 px-0.5' : ''}`}
              >
                {typeof label === 'number' ? `[${label}]` : JSON.stringify(label)}
              </span>
              <span className="text-zinc-500">: </span>
            </>
          )}

          {isContainer ? (
            isEmpty ? (
              <span className="text-zinc-400">
                {openBracket}
                {closeBracket}
              </span>
            ) : isOpen ? (
              <span className="text-zinc-400">
                {openBracket}{' '}
                <span className="text-[10px] text-zinc-500">{countLabel}</span>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setOverride({ seq: expandGeneration.seq, open: true })}
                className="rounded px-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
              >
                {openBracket} <span className="text-[11px] text-zinc-500">{countLabel}</span> {closeBracket}
              </button>
            )
          ) : (
            renderPrimitive()
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover/node:opacity-100">
          <button
            type="button"
            onClick={() => onCopy(`${jsonPath}:path`, jsonPath, `Copied path ${jsonPath}`)}
            className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0 text-[10px] text-zinc-400 hover:border-zinc-700 hover:text-zinc-100"
            title={`Copy path (${jsonPath})`}
          >
            {copiedKey === `${jsonPath}:path` ? <Check className="inline h-2.5 w-2.5 text-emerald-400" /> : 'Path'}
          </button>
          <button
            type="button"
            onClick={() => onCopy(`${jsonPath}:val`, formatCopyValue(value), `Copied value at ${jsonPath}`)}
            className="rounded border border-zinc-800 bg-zinc-950 p-0.5 text-zinc-400 hover:border-zinc-700 hover:text-zinc-100"
            title="Copy value"
            aria-label={`Copy value at ${jsonPath}`}
          >
            {copiedKey === `${jsonPath}:val` ? (
              <Check className="h-2.5 w-2.5 text-emerald-400" />
            ) : (
              <Copy className="h-2.5 w-2.5" />
            )}
          </button>
        </div>
      </div>

      {isContainer && !isEmpty && isOpen && (
        <div>
          {visibleEntries.map(([childKey, childVal]) => (
            <JsonTreeNode
              key={String(childKey)}
              label={childKey}
              value={childVal}
              path={[...path, childKey]}
              depth={depth + 1}
              query={query}
              expandGeneration={expandGeneration}
              copiedKey={copiedKey}
              onCopy={onCopy}
            />
          ))}
          <div
            className="px-1.5 text-zinc-400"
            style={{ paddingLeft: `${depth * 16 + 26}px` }}
          >
            {closeBracket}
          </div>
        </div>
      )}
    </div>
  );
}

export function JsonTreeView({ value, onCopyFeedback }: JsonTreeViewProps) {
  const [search, setSearch] = useState('');
  const [expandGeneration, setExpandGeneration] = useState<{ mode: 'default' | 'all' | 'none'; seq: number }>({
    mode: 'default',
    seq: 0,
  });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const normalizedQuery = search.trim().toLowerCase();
  const hasMatch = useMemo(
    () => nodeMatchesQuery(null, value, normalizedQuery),
    [value, normalizedQuery]
  );

  const handleCopy = (id: string, text: string, feedback: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedKey(id);
    onCopyFeedback?.(feedback);
    window.setTimeout(() => {
      setCopiedKey((current) => (current === id ? null : current));
    }, 1400);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-zinc-950">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/50 px-3 py-1.5">
        <div className="flex min-w-44 flex-1 items-center gap-1.5 rounded border border-zinc-800 bg-zinc-950 px-2 py-1">
          <Search className="h-3 w-3 shrink-0 text-zinc-500" />
          <input
            type="text"
            aria-label="Filter JSON tree"
            placeholder="Filter keys or values…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full bg-transparent text-xs text-zinc-200 outline-none placeholder:text-zinc-600"
          />
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setExpandGeneration((prev) => ({ mode: 'all', seq: prev.seq + 1 }))}
            className="flex items-center gap-1 rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
            title="Expand all nodes"
          >
            <ChevronsUpDown className="h-3 w-3" />
            Expand all
          </button>
          <button
            type="button"
            onClick={() => setExpandGeneration((prev) => ({ mode: 'none', seq: prev.seq + 1 }))}
            className="flex items-center gap-1 rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
            title="Collapse nested nodes"
          >
            <ChevronsDownUp className="h-3 w-3" />
            Collapse
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3" role="tree" aria-label="JSON tree">
        {normalizedQuery && !hasMatch ? (
          <div className="py-8 text-center text-xs text-zinc-500">
            No keys or values matching &ldquo;{search.trim()}&rdquo;.
          </div>
        ) : (
          <JsonTreeNode
            label={null}
            value={value}
            path={[]}
            depth={0}
            query={normalizedQuery}
            expandGeneration={expandGeneration}
            copiedKey={copiedKey}
            onCopy={handleCopy}
          />
        )}
      </div>
    </div>
  );
}
