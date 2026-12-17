import { useEffect, useMemo, useState } from 'react';
import { RotateCcw, Search, X } from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDING_DEFINITIONS,
  findConflictingAction,
  formatKeybinding,
  keybindingFromKeyboardEvent,
  setRecordingKeybinding,
  type KeybindingActionId,
  type KeybindingCategory,
} from '../utils/keybindings';

const CATEGORIES: KeybindingCategory[] = ['File', 'View', 'Query', 'Help'];

export function KeybindingsSettingsPanel() {
  const { keybindings, setKeybinding, resetKeybinding, resetAllKeybindings } = useWorkspaceStore();

  const [filter, setFilter] = useState('');
  const [recordingId, setRecordingId] = useState<KeybindingActionId | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const hasCustomizations = useMemo(
    () => KEYBINDING_DEFINITIONS.some((def) => keybindings[def.id] !== DEFAULT_KEYBINDINGS[def.id]),
    [keybindings]
  );

  useEffect(() => {
    setRecordingKeybinding(recordingId !== null);
    return () => {
      setRecordingKeybinding(false);
    };
  }, [recordingId]);

  useEffect(() => {
    if (!recordingId) return;

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        setRecordingId(null);
        return;
      }

      // Unmodified Backspace or Delete clears the binding
      if (
        (e.key === 'Backspace' || e.key === 'Delete') &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        setKeybinding(recordingId, '');
        setNotice(`Cleared shortcut for "${KEYBINDING_DEFINITIONS.find((d) => d.id === recordingId)?.label ?? recordingId}".`);
        setRecordingId(null);
        return;
      }

      const captured = keybindingFromKeyboardEvent(e);
      if (!captured) return;

      const hasModifier = e.ctrlKey || e.metaKey || e.altKey;
      const isFunctionKey = /^F([1-9]|1[0-2])$/.test(captured);
      if (!hasModifier && !isFunctionKey) {
        setNotice('Use Ctrl/Cmd, Alt, or a function key (F1–F12) so normal typing is not interrupted.');
        return;
      }

      const conflictId = findConflictingAction(keybindings, recordingId, captured);
      setKeybinding(recordingId, captured);
      if (conflictId) {
        const conflictDef = KEYBINDING_DEFINITIONS.find((d) => d.id === conflictId);
        setNotice(
          `Assigned ${formatKeybinding(captured)} (removed from "${conflictDef?.label ?? conflictId}").`
        );
      } else {
        setNotice(null);
      }
      setRecordingId(null);
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [keybindings, recordingId, setKeybinding]);

  const query = filter.trim().toLowerCase();
  const grouped = useMemo(() => {
    return CATEGORIES.map((category) => {
      const items = KEYBINDING_DEFINITIONS.filter((def) => {
        if (def.category !== category) return false;
        if (!query) return true;
        const formatted = formatKeybinding(keybindings[def.id]).toLowerCase();
        return (
          def.label.toLowerCase().includes(query) ||
          def.description.toLowerCase().includes(query) ||
          category.toLowerCase().includes(query) ||
          formatted.includes(query)
        );
      });
      return { category, items };
    }).filter((g) => g.items.length > 0);
  }, [keybindings, query]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="mb-1 text-sm font-semibold text-zinc-100">Keyboard Shortcuts</h3>
          <p className="text-[11px] text-zinc-500">
            Click a shortcut to record a new key combination. Press <kbd className="rounded bg-zinc-800 px-1 text-[10px] text-zinc-300">Esc</kbd> to cancel or <kbd className="rounded bg-zinc-800 px-1 text-[10px] text-zinc-300">Backspace</kbd> to clear.
          </p>
        </div>
        <button
          type="button"
          disabled={!hasCustomizations}
          onClick={() => {
            setRecordingId(null);
            resetAllKeybindings();
            setNotice('Restored all keyboard shortcuts to defaults.');
          }}
          className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw className="h-3 w-3" />
          Reset All
        </button>
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
        <input
          type="text"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter shortcuts by action or key…"
          className="w-full rounded border border-zinc-800 bg-zinc-900 py-1.5 pr-7 pl-8 text-xs text-zinc-100 outline-none placeholder:text-zinc-500 focus:border-sky-500"
        />
        {filter && (
          <button
            type="button"
            onClick={() => setFilter('')}
            className="absolute top-1/2 right-2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200"
            aria-label="Clear filter"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {notice && (
        <div className="rounded border border-sky-800/60 bg-sky-950/30 px-3 py-1.5 text-[11px] text-sky-300">
          {notice}
        </div>
      )}

      {grouped.length === 0 ? (
        <div className="rounded-md border border-zinc-800 bg-zinc-900/40 px-4 py-6 text-center text-xs text-zinc-500">
          No shortcuts match &ldquo;{filter}&rdquo;.
        </div>
      ) : (
        <div className="space-y-4">
          {grouped.map(({ category, items }) => (
            <div key={category}>
              <div className="mb-1.5 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase">
                {category}
              </div>
              <div className="divide-y divide-zinc-800/80 rounded-md border border-zinc-800 bg-zinc-900/40">
                {items.map((def) => {
                  const current = keybindings[def.id];
                  const isRecording = recordingId === def.id;
                  const isModified = current !== DEFAULT_KEYBINDINGS[def.id];
                  const formatted = formatKeybinding(current);

                  return (
                    <div
                      key={def.id}
                      className="flex items-center justify-between gap-3 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-zinc-200">{def.label}</div>
                        <div className="truncate text-[11px] text-zinc-500">{def.description}</div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setNotice(null);
                            setRecordingId(isRecording ? null : def.id);
                          }}
                          className={`min-w-28 rounded border px-2.5 py-1 text-center font-mono text-[11px] transition-colors ${
                            isRecording
                              ? 'animate-pulse border-sky-500 bg-sky-500/15 text-sky-300'
                              : isModified
                                ? 'border-sky-600/60 bg-zinc-800 text-sky-300 hover:border-sky-500'
                                : formatted
                                  ? 'border-zinc-700 bg-zinc-800/80 text-zinc-200 hover:border-zinc-500'
                                  : 'border-zinc-800 bg-zinc-900 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300'
                          }`}
                          title={isRecording ? 'Press desired key combination (Esc to cancel)' : 'Click to record new shortcut'}
                        >
                          {isRecording ? 'Press keys…' : formatted || 'Unassigned'}
                        </button>

                        {formatted && !isRecording && (
                          <button
                            type="button"
                            onClick={() => {
                              setKeybinding(def.id, '');
                              setNotice(null);
                            }}
                            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                            title="Clear shortcut"
                            aria-label={`Clear ${def.label} shortcut`}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}

                        {isModified && !isRecording && (
                          <button
                            type="button"
                            onClick={() => {
                              const defaultBinding = DEFAULT_KEYBINDINGS[def.id];
                              const conflictId = findConflictingAction(keybindings, def.id, defaultBinding);
                              resetKeybinding(def.id);
                              if (conflictId && defaultBinding) {
                                const conflictDef = KEYBINDING_DEFINITIONS.find((d) => d.id === conflictId);
                                setNotice(
                                  `Restored ${formatKeybinding(defaultBinding)} (removed from "${conflictDef?.label ?? conflictId}").`
                                );
                              } else {
                                setNotice(null);
                              }
                            }}
                            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-sky-300"
                            title={`Reset to default (${formatKeybinding(DEFAULT_KEYBINDINGS[def.id]) || 'Unassigned'})`}
                            aria-label={`Reset ${def.label} shortcut to default`}
                          >
                            <RotateCcw className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
