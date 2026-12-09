import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, RefreshCw, Sparkles } from 'lucide-react';
import type { AiModelInfo } from '../api/types';

interface ModelComboboxProps {
  value: string;
  onChange: (value: string) => void;
  models: AiModelInfo[];
  loading?: boolean;
  onRefresh?: () => void;
  placeholder?: string;
  source?: string;
  warning?: string | null;
}

export function ModelCombobox({
  value,
  onChange,
  models,
  loading = false,
  onRefresh,
  placeholder = 'Type or select a model…',
  source,
  warning,
}: ModelComboboxProps) {
  const [open, setOpen] = useState(false);
  const [filterText, setFilterText] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [menuRect, setMenuRect] = useState<{ top: number; left: number; width: number; openUp: boolean } | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const filteredModels = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return models.slice(0, 120);
    return models
      .filter((m) => `${m.id} ${m.name ?? ''}`.toLowerCase().includes(q))
      .slice(0, 120);
  }, [models, filterText]);

  const updateMenuPosition = () => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < 240 && rect.top > 240;
    setMenuRect({
      top: openUp ? rect.top - 4 : rect.bottom + 4,
      left: rect.left,
      width: rect.width,
      openUp,
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
    setHighlightedIndex(0);
  }, [open, filteredModels.length]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (containerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
      setFilterText('');
    };
    const onScrollOrResize = () => updateMenuPosition();
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open]);

  const selectModel = (modelId: string) => {
    onChange(modelId);
    setFilterText('');
    setOpen(false);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5">
        <div
          ref={containerRef}
          className="relative flex flex-1 items-center rounded-md border border-zinc-700/80 bg-zinc-900 transition-colors focus-within:border-sky-500 hover:border-zinc-600"
        >
          <input
            ref={inputRef}
            type="text"
            className="w-full bg-transparent px-2.5 py-1.5 pr-8 font-mono text-xs text-zinc-100 outline-none placeholder:font-sans placeholder:text-zinc-500"
            value={value}
            placeholder={placeholder}
            onFocus={() => {
              setFilterText('');
              setOpen(true);
            }}
            onChange={(e) => {
              const next = e.target.value;
              onChange(next);
              setFilterText(next);
              if (!open) setOpen(true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setOpen(false);
                setFilterText('');
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (!open) setOpen(true);
                else setHighlightedIndex((i) => Math.min(i + 1, Math.max(0, filteredModels.length - 1)));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlightedIndex((i) => Math.max(i - 1, 0));
              } else if (e.key === 'Enter' && open && filteredModels[highlightedIndex]) {
                e.preventDefault();
                selectModel(filteredModels[highlightedIndex].id);
              }
            }}
          />
          <button
            type="button"
            tabIndex={-1}
            onClick={() => {
              if (open) {
                setOpen(false);
                setFilterText('');
              } else {
                setFilterText('');
                setOpen(true);
                inputRef.current?.focus();
              }
            }}
            className="absolute right-1.5 rounded p-1 text-zinc-400 hover:text-zinc-200"
            title="Show available models"
          >
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
        </div>

        {onRefresh && (
          <button
            type="button"
            disabled={loading}
            onClick={onRefresh}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-zinc-700/80 bg-zinc-900 px-2.5 text-xs text-zinc-300 transition-colors hover:border-zinc-600 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
            title="Fetch latest model names from provider"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-sky-400' : ''}`} />
            <span>{loading ? 'Loading…' : 'Refresh'}</span>
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
        <span className="flex items-center gap-1 text-zinc-500">
          <Sparkles className="h-2.5 w-2.5 text-sky-400/80" />
          {loading
            ? 'Fetching models from provider…'
            : source === 'live' && models.length > 0
              ? `Live catalog · ${models.length} model${models.length === 1 ? '' : 's'} (or type any custom ID)`
              : 'Click Refresh to load models from this provider (or type a model ID)'}
        </span>
        {warning && <span className="text-amber-400/90">{warning}</span>}
      </div>

      {open &&
        menuRect &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            style={{
              position: 'fixed',
              top: menuRect.top,
              left: menuRect.left,
              width: menuRect.width,
              transform: menuRect.openUp ? 'translateY(-100%)' : undefined,
            }}
            className="z-[200] max-h-64 overflow-y-auto rounded-md border border-zinc-700/90 bg-zinc-900 py-1 shadow-2xl"
          >
            {models.length === 0 ? (
              <div className="flex items-center justify-between gap-2 px-3 py-2 text-[11px] text-zinc-400">
                <span>No models loaded yet. Click Refresh to fetch live models from this provider.</span>
                {onRefresh && (
                  <button
                    type="button"
                    disabled={loading}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => onRefresh()}
                    className="flex shrink-0 items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-sky-300 hover:bg-zinc-700 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                    Refresh
                  </button>
                )}
              </div>
            ) : filteredModels.length === 0 ? (
              <div className="px-3 py-2 text-[11px] text-zinc-400">
                No catalog match — press Enter or keep typing to use custom model{' '}
                <code className="rounded bg-zinc-800 px-1 py-0.5 text-sky-300">{value || '…'}</code>
              </div>
            ) : (
              filteredModels.map((m, idx) => {
                const isSelected = m.id === value;
                const isHighlighted = idx === highlightedIndex;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setHighlightedIndex(idx)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => selectModel(m.id)}
                    className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left transition-colors ${
                      isSelected
                        ? 'bg-sky-500/15 text-sky-300'
                        : isHighlighted
                          ? 'bg-zinc-800 text-zinc-100'
                          : 'text-zinc-300 hover:bg-zinc-800/80'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono text-[11px]">{m.id}</div>
                      {m.name && m.name !== m.id && (
                        <div className="truncate text-[10px] text-zinc-500">{m.name}</div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span
                        className={`rounded px-1 py-0.5 text-[9px] uppercase ${
                          m.source === 'live'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-zinc-800 text-zinc-500'
                        }`}
                      >
                        {m.source === 'live' ? 'live' : 'preset'}
                      </span>
                      {isSelected && <Check className="h-3.5 w-3.5 text-sky-400" />}
                    </div>
                  </button>
                );
              })
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
