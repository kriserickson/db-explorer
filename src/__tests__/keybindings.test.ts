import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_KEYBINDINGS,
  findConflictingAction,
  formatKeybinding,
  keybindingFromKeyboardEvent,
  matchesKeybinding,
  normalizeKeybinding,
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
});
