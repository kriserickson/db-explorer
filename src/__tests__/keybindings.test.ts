import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_KEYBINDINGS,
  KEYBINDINGS_STORAGE_KEY,
  findConflictingAction,
  formatKeybinding,
  keybindingFromKeyboardEvent,
  loadStoredKeybindings,
  matchesKeybinding,
  normalizeKeybinding,
  resolveGlobalShortcutAction,
} from '../utils/keybindings';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

function makeKeyEvent(overrides: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    key: '',
    code: '',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  } as KeyboardEvent;
}

describe('keybindings', () => {
  beforeEach(() => {
    useWorkspaceStore.getState().resetAllKeybindings();
  });

  it('normalizes modifier order and key casing', () => {
    expect(normalizeKeybinding('shift+ctrl+n')).toBe('Mod+Shift+N');
    expect(normalizeKeybinding('CmdOrCtrl+,')).toBe('Mod+,');
    expect(normalizeKeybinding('shift+alt+f')).toBe('Alt+Shift+F');
    expect(normalizeKeybinding('f5')).toBe('F5');
    expect(normalizeKeybinding('   ')).toBe('');
  });

  it('formats bindings for Windows/Linux and macOS', () => {
    expect(formatKeybinding('Mod+Shift+N', false)).toBe('Ctrl+Shift+N');
    expect(formatKeybinding('Mod+Shift+N', true)).toBe('⌘⇧N');
    expect(formatKeybinding('Mod+Enter', false)).toBe('Ctrl+Enter');
    expect(formatKeybinding('Mod+Enter', true)).toBe('⌘↩');
    expect(formatKeybinding('Alt+Shift+F', false)).toBe('Alt+Shift+F');
    expect(formatKeybinding('Alt+Shift+F', true)).toBe('⌥⇧F');
    expect(formatKeybinding('', false)).toBe('');
  });

  it('extracts and matches keyboard events reliably across modifiers and codes', () => {
    const runEvent = makeKeyEvent({ key: 'Enter', code: 'Enter', ctrlKey: true });
    expect(keybindingFromKeyboardEvent(runEvent, false)).toBe('Mod+Enter');
    expect(matchesKeybinding(runEvent, 'Mod+Enter', false)).toBe(true);
    expect(matchesKeybinding(runEvent, 'F5', false)).toBe(false);

    const macSettingsEvent = makeKeyEvent({ key: ',', code: 'Comma', metaKey: true });
    expect(matchesKeybinding(macSettingsEvent, 'Mod+,', true)).toBe(true);

    const formatEvent = makeKeyEvent({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true });
    expect(matchesKeybinding(formatEvent, 'Alt+Shift+F', false)).toBe(true);

    const helpEvent = makeKeyEvent({ key: 'F1', code: 'F1' });
    expect(matchesKeybinding(helpEvent, 'F1', false)).toBe(true);

    // Lone modifiers and bare Escape return null
    expect(keybindingFromKeyboardEvent(makeKeyEvent({ key: 'Control', code: 'ControlLeft', ctrlKey: true }), false)).toBeNull();
    expect(keybindingFromKeyboardEvent(makeKeyEvent({ key: 'Escape', code: 'Escape' }), false)).toBeNull();
  });

  it('detects conflicting bindings across actions', () => {
    expect(findConflictingAction(DEFAULT_KEYBINDINGS, 'query-run', 'Mod+S')).toBe('file-save');
    expect(findConflictingAction(DEFAULT_KEYBINDINGS, 'file-save', 'Mod+S')).toBeNull();
    expect(findConflictingAction(DEFAULT_KEYBINDINGS, 'query-run', 'F5')).toBeNull();
    expect(findConflictingAction(DEFAULT_KEYBINDINGS, 'query-run', '')).toBeNull();
  });

  it('updates, clears, and resets keybindings in workspace store', () => {
    const store = useWorkspaceStore.getState();
    store.setKeybinding('query-run', 'F5');
    expect(useWorkspaceStore.getState().keybindings['query-run']).toBe('F5');

    store.setKeybinding('query-run', '');
    expect(useWorkspaceStore.getState().keybindings['query-run']).toBe('');

    store.resetKeybinding('query-run');
    expect(useWorkspaceStore.getState().keybindings['query-run']).toBe(DEFAULT_KEYBINDINGS['query-run']);

    store.setKeybinding('file-save', 'Mod+Shift+S');
    store.resetAllKeybindings();
    expect(useWorkspaceStore.getState().keybindings).toEqual(DEFAULT_KEYBINDINGS);
  });

  it('prefers logical event.key on AZERTY so Ctrl+Z never triggers Close Tab (Mod+W)', () => {
    const azertyUndo = makeKeyEvent({ key: 'z', code: 'KeyW', ctrlKey: true });
    expect(keybindingFromKeyboardEvent(azertyUndo, false)).toBe('Mod+Z');
    expect(matchesKeybinding(azertyUndo, DEFAULT_KEYBINDINGS['file-close-tab'], false)).toBe(false);
    expect(
      resolveGlobalShortcutAction(azertyUndo, DEFAULT_KEYBINDINGS, { hasActiveTab: true, isMac: false })
    ).toBeNull();

    const azertyCloseTab = makeKeyEvent({ key: 'w', code: 'KeyZ', ctrlKey: true });
    expect(keybindingFromKeyboardEvent(azertyCloseTab, false)).toBe('Mod+W');
    expect(
      resolveGlobalShortcutAction(azertyCloseTab, DEFAULT_KEYBINDINGS, { hasActiveTab: true, isMac: false })
    ).toBe('file-close-tab');

    // macOS Option+Shift+F emits a non-ASCII composed character ("Ï"); fall back to physical code
    const macOptionFormat = makeKeyEvent({ key: 'Ï', code: 'KeyF', altKey: true, shiftKey: true });
    expect(keybindingFromKeyboardEvent(macOptionFormat, true)).toBe('Alt+Shift+F');
    expect(matchesKeybinding(macOptionFormat, 'Alt+Shift+F', true)).toBe(true);
  });

  it('yields global shortcuts like Ctrl+Enter and Alt+Shift+F when a modal dialog (e.g. JsonCellModal) is open', () => {
    const runQuery = vi.fn();
    const formatSql = vi.fn();
    const origDocument = globalThis.document;
    try {
      // Simulate an open modal dialog in DOM (e.g. JsonCellModal with role="dialog" aria-modal="true")
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          querySelector: (selector: string) =>
            selector === '[role="dialog"][aria-modal="true"]' ? ({} as Element) : null,
        },
      });

      const saveJsonEvent = makeKeyEvent({ key: 'Enter', code: 'Enter', ctrlKey: true });
      const formatJsonEvent = makeKeyEvent({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true });

      const runAction = resolveGlobalShortcutAction(saveJsonEvent, DEFAULT_KEYBINDINGS, {
        hasActiveTab: true,
        isMac: false,
      });
      const formatAction = resolveGlobalShortcutAction(formatJsonEvent, DEFAULT_KEYBINDINGS, {
        hasActiveTab: true,
        isMac: false,
      });

      if (runAction === 'query-run') runQuery();
      if (formatAction === 'query-format') formatSql();

      expect(runAction).toBeNull();
      expect(formatAction).toBeNull();
      expect(runQuery).not.toHaveBeenCalled();
      expect(formatSql).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: origDocument,
      });
    }
  });

  it('resolves shortcut conflicts atomically on assignment, reset, and reload', () => {
    const storage = new Map<string, string>();
    const origWindow = globalThis.window;
    try {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          localStorage: {
            getItem: (k: string) => storage.get(k) ?? null,
            setItem: (k: string, v: string) => {
              storage.set(k, v);
            },
          },
        },
      });

      const store = useWorkspaceStore.getState();
      // Assign Ctrl+S to Run Query -> Save loses Mod+S
      store.setKeybinding('query-run', 'Mod+S');
      expect(useWorkspaceStore.getState().keybindings['query-run']).toBe('Mod+S');
      expect(useWorkspaceStore.getState().keybindings['file-save']).toBe('');

      // Reset Save to default (Mod+S) -> Run Query loses Mod+S in the same update
      store.resetKeybinding('file-save');
      const afterReset = useWorkspaceStore.getState().keybindings;
      expect(afterReset['file-save']).toBe('Mod+S');
      expect(afterReset['query-run']).toBe('');

      // Reload from persisted localStorage -> still only one action owns Mod+S
      expect(storage.has(KEYBINDINGS_STORAGE_KEY)).toBe(true);
      const reloaded = loadStoredKeybindings();
      const ownersOfModS = Object.entries(reloaded)
        .filter(([, binding]) => binding === 'Mod+S')
        .map(([id]) => id);
      expect(ownersOfModS).toEqual(['file-save']);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: origWindow,
      });
    }
  });
});
