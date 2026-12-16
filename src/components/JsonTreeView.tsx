import { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy, Search } from 'lucide-react';
import { formatJsonAst, formatJsonPath, type JsonAstNode } from '../utils/jsonCell';

interface JsonTreeViewProps {
  node: JsonAstNode;
  onCopyFeedback?: (message: string) => void;
}

const DEFAULT_EXPAND_DEPTH = 3;

function nodeMatchesQuery(key: string | number | null, node: JsonAstNode, query: string): boolean {
  if (!query) return true;
  if (key !== null && String(key).toLowerCase().includes(query)) return true;
  switch (node.kind) {
    case 'null':
      return 'null'.includes(query);
    case 'boolean':
      return String(node.value).includes(query);
    case 'number':
      return node.raw.toLowerCase().includes(query);
    case 'string':
      return node.value.toLowerCase().includes(query);
    case 'array':
      return node.items.some((item, idx) => nodeMatchesQuery(idx, item, query));
    case 'object':
      return node.entries.some((entry) => nodeMatchesQuery(entry.key, entry.value, query));
  }
}

function formatCopyNode(node: JsonAstNode): string {
  switch (node.kind) {
    case 'string':
      return node.value;
    case 'null':
      return 'null';
    case 'boolean':
      return String(node.value);
    case 'number':
      return node.raw;
    case 'array':
    case 'object':
      return formatJsonAst(node, 2);
  }
}

interface TreeNodeProps {
  label: string | number | null;
  node: JsonAstNode;
  path: (string | number)[];
  depth: number;
  query: string;
  expandGeneration: { mode: 'default' | 'all' | 'none'; seq: number };
  copiedKey: string | null;
  onCopy: (id: string, text: string, feedback: string) => void;
}

function JsonTreeNode({
  label,
  node,
  path,
  depth,
  query,
  expandGeneration,
  copiedKey,
  onCopy,
}: TreeNodeProps) {
  const isArray = node.kind === 'array';
  const isObject = node.kind === 'object';
  const isContainer = isArray || isObject;

  const entries = useMemo((): [string | number, JsonAstNode][] => {
    if (node.kind === 'array') return node.items.map((item, idx) => [idx, item]);
    if (node.kind === 'object') return node.entries.map((entry) => [entry.key, entry.value]);
    return [];
  }, [node]);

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
    if (label !== null && String(label).toLowerCase().includes(query)) return entries;
    return entries.filter(([k, v]) => nodeMatchesQuery(k, v, query));
  }, [entries, isContainer, label, query]);

  const keyMatches = Boolean(query && label !== null && String(label).toLowerCase().includes(query));
  const primitiveText =
    node.kind === 'null'
      ? 'null'
      : node.kind === 'boolean'
        ? String(node.value)
        : node.kind === 'number'
          ? node.raw
          : node.kind === 'string'
            ? node.value
            : '';
  const primitiveMatches = Boolean(query && !isContainer && primitiveText.toLowerCase().includes(query));

  const renderPrimitive = () => {
    if (node.kind === 'null') {
      return <span className={`italic text-zinc-500 ${primitiveMatches ? 'rounded bg-amber-500/25 px-0.5' : ''}`}>null</span>;
    }
    if (node.kind === 'string') {
      return (
        <span className={`break-all text-emerald-300 ${primitiveMatches ? 'rounded bg-amber-500/25 px-0.5' : ''}`}>
          {node.raw}
        </span>
      );
    }
    if (node.kind === 'number') {
      return <span className={`text-amber-300 ${primitiveMatches ? 'rounded bg-amber-500/25 px-0.5' : ''}`}>{node.raw}</span>;
    }
    if (node.kind === 'boolean') {
      return <span className={`text-violet-300 ${primitiveMatches ? 'rounded bg-amber-500/25 px-0.5' : ''}`}>{String(node.value)}</span>;
    }
    return null;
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
            onClick={() => onCopy(`${jsonPath}:val`, formatCopyNode(node), `Copied value at ${jsonPath}`)}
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
          {visibleEntries.map(([childKey, childNode], idx) => (
            <JsonTreeNode
              key={`${String(childKey)}-${idx}`}
              label={childKey}
              node={childNode}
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

export function JsonTreeView({ node, onCopyFeedback }: JsonTreeViewProps) {
  const [search, setSearch] = useState('');
  const [expandGeneration, setExpandGeneration] = useState<{ mode: 'default' | 'all' | 'none'; seq: number }>({
    mode: 'default',
    seq: 0,
  });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const normalizedQuery = search.trim().toLowerCase();
  const hasMatch = useMemo(
    () => nodeMatchesQuery(null, node, normalizedQuery),
    [node, normalizedQuery]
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
            node={node}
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
