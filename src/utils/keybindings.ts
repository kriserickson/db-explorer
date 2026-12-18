export type KeybindingCategory = 'File' | 'View' | 'Query' | 'Help';

export type KeybindingActionId =
  | 'file-new'
  | 'file-new-scratch'
  | 'file-open'
  | 'file-save'
  | 'file-close-tab'
  | 'project-manage'
  | 'connection-new'
  | 'open-settings'
  | 'view-command-palette'
  | 'view-toggle-sidebar'
  | 'view-toggle-results'
  | 'view-toggle-ai'
  | 'view-toggle-toolbar'
  | 'view-reset-layout'
  | 'view-fullscreen'
  | 'query-run'
  | 'query-cancel'
  | 'query-format'
  | 'help-open'
  | 'help-check-updates';

export interface KeybindingDefinition {
  id: KeybindingActionId;
  category: KeybindingCategory;
  label: string;
  description: string;
  defaultBinding: string;
}

export const KEYBINDING_DEFINITIONS: KeybindingDefinition[] = [
  {
    id: 'file-new',
    category: 'File',
    label: 'New SQL File',
    description: 'Create a tracked .sql file in the active project',
    defaultBinding: 'Mod+N',
  },
  {
    id: 'file-new-scratch',
    category: 'File',
    label: 'New Scratch Console',
    description: 'Open a new untitled SQL query tab',
    defaultBinding: 'Mod+Shift+N',
  },
  {
    id: 'file-open',
    category: 'File',
    label: 'Open SQL File',
    description: 'Open an existing .sql file from disk',
    defaultBinding: 'Mod+O',
  },
  {
    id: 'file-save',
    category: 'File',
    label: 'Save',
    description: 'Save the active SQL tab',
    defaultBinding: 'Mod+S',
  },
  {
    id: 'file-close-tab',
    category: 'File',
    label: 'Close Tab',
    description: 'Close the active editor tab',
    defaultBinding: 'Mod+W',
  },
  {
    id: 'project-manage',
    category: 'File',
    label: 'Manage Projects',
    description: 'Open the project manager dialog',
    defaultBinding: '',
  },
  {
    id: 'connection-new',
    category: 'File',
    label: 'New Connection',
    description: 'Add a database connection to the active project',
    defaultBinding: '',
  },
  {
    id: 'open-settings',
    category: 'File',
    label: 'Settings',
    description: 'Open application settings',
    defaultBinding: 'Mod+,',
  },
  {
    id: 'view-command-palette',
    category: 'View',
    label: 'Command Palette',
    description: 'Jump to SQL files, tables, connections, or actions',
    defaultBinding: 'Mod+K',
  },
  {
    id: 'view-toggle-sidebar',
    category: 'View',
    label: 'Toggle Left Sidebar',
    description: 'Show or hide the project & database explorer sidebar',
    defaultBinding: 'Mod+B',
  },
  {
    id: 'view-toggle-results',
    category: 'View',
    label: 'Toggle Results Panel',
    description: 'Show or hide the bottom query results panel',
    defaultBinding: 'Mod+J',
  },
  {
    id: 'view-toggle-ai',
    category: 'View',
    label: 'Toggle AI Assistant',
    description: 'Show or hide the right AI assistant sidebar',
    defaultBinding: 'Mod+Shift+I',
  },
  {
    id: 'view-toggle-toolbar',
    category: 'View',
    label: 'Toggle Tab Button Bar',
    description: 'Show or hide the toolbar below the editor tabs',
    defaultBinding: '',
  },
  {
    id: 'view-reset-layout',
    category: 'View',
    label: 'Reset Layout',
    description: 'Restore all panels and default pane sizes',
    defaultBinding: '',
  },
  {
    id: 'view-fullscreen',
    category: 'View',
    label: 'Toggle Full Screen',
    description: 'Enter or exit full screen mode',
    defaultBinding: 'F11',
  },
  {
    id: 'query-run',
    category: 'Query',
    label: 'Run Query',
    description: 'Execute the active SQL query or selected statements',
    defaultBinding: 'Mod+Enter',
  },
  {
    id: 'query-cancel',
    category: 'Query',
    label: 'Cancel Running Query',
    description: 'Cancel the currently executing SQL query',
    defaultBinding: '',
  },
  {
    id: 'query-format',
    category: 'Query',
    label: 'Format SQL',
    description: 'Format SQL in the active editor tab',
    defaultBinding: 'Alt+Shift+F',
  },
  {
    id: 'help-open',
    category: 'Help',
    label: 'DB Explorer Help',
    description: 'Search guides and keyboard shortcuts',
    defaultBinding: 'F1',
  },
  {
    id: 'help-check-updates',
    category: 'Help',
    label: 'Check for Updates',
    description: 'Open Updates and check GitHub Releases',
    defaultBinding: '',
  },
];

export type KeybindingsMap = Record<KeybindingActionId, string>;

export const DEFAULT_KEYBINDINGS: KeybindingsMap = Object.fromEntries(
  KEYBINDING_DEFINITIONS.map((def) => [def.id, def.defaultBinding])
) as KeybindingsMap;

export const KEYBINDINGS_STORAGE_KEY = 'dbexplorer.keybindings';

let recordingKeybinding = false;

export function isRecordingKeybinding(): boolean {
  return recordingKeybinding;
}

export function setRecordingKeybinding(active: boolean): void {
  recordingKeybinding = active;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
}

const CODE_TO_KEY: Record<string, string> = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Space: 'Space',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
};

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph']);

function canonicalizeKeyToken(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'space' || lower === ' ') return 'Space';
  if (lower === 'enter' || lower === 'return') return 'Enter';
  if (lower === 'esc' || lower === 'escape') return 'Escape';
  if (lower === 'tab') return 'Tab';
  if (lower === 'backspace') return 'Backspace';
  if (lower === 'delete' || lower === 'del') return 'Delete';
  if (lower === 'insert' || lower === 'ins') return 'Insert';
  if (lower === 'home') return 'Home';
  if (lower === 'end') return 'End';
  if (lower === 'pageup') return 'PageUp';
  if (lower === 'pagedown') return 'PageDown';
  if (lower === 'arrowup' || lower === 'up') return 'ArrowUp';
  if (lower === 'arrowdown' || lower === 'down') return 'ArrowDown';
  if (lower === 'arrowleft' || lower === 'left') return 'ArrowLeft';
  if (lower === 'arrowright' || lower === 'right') return 'ArrowRight';
  if (/^f([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
  if (trimmed.length === 1) return trimmed.toUpperCase();
  return trimmed;
}

export function normalizeKeybinding(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const parts = trimmed.split('+').map((p) => p.trim()).filter(Boolean);
  let hasMod = false;
  let hasCtrl = false;
  let hasAlt = false;
  let hasShift = false;
  let key = '';

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'mod' || lower === 'cmdorctrl' || lower === 'cmd' || lower === 'meta' || lower === 'command') {
      hasMod = true;
    } else if (lower === 'ctrl' || lower === 'control') {
      hasCtrl = true;
    } else if (lower === 'alt' || lower === 'option' || lower === 'opt') {
      hasAlt = true;
    } else if (lower === 'shift') {
      hasShift = true;
    } else {
      key = canonicalizeKeyToken(part);
    }
  }

  if (!key) return '';

  // On non-Mac, Ctrl and Mod are equivalent in canonical user bindings; keep Mod so bindings stay cross-platform.
  if (hasCtrl && !hasMod) {
    hasMod = true;
  }

  const ordered: string[] = [];
  if (hasMod) ordered.push('Mod');
  if (hasAlt) ordered.push('Alt');
  if (hasShift) ordered.push('Shift');
  ordered.push(key);
  return ordered.join('+');
}

const ASCII_SHORTCUT_PUNCTUATION = new Set([',', '.', '/', '\\', ';', "'", '[', ']', '-', '=', '`']);

function extractEventKey(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;

  // Prefer logical event.key for ASCII letters, digits, punctuation, function keys, and named keys
  // so non-US layouts (e.g. AZERTY Ctrl+Z with code "KeyW") resolve to the logical key.
  if (e.key && e.key !== 'Unidentified' && e.key !== 'Dead') {
    if (/^[a-zA-Z0-9]$/.test(e.key)) {
      return e.key.toUpperCase();
    }
    if (ASCII_SHORTCUT_PUNCTUATION.has(e.key)) {
      return e.key;
    }
    if (/^F([1-9]|1[0-2])$/i.test(e.key)) {
      return e.key.toUpperCase();
    }
    const named = canonicalizeKeyToken(e.key);
    if (
      named === 'Space' ||
      named === 'Enter' ||
      named === 'Escape' ||
      named === 'Tab' ||
      named === 'Backspace' ||
      named === 'Delete' ||
      named === 'Insert' ||
      named === 'Home' ||
      named === 'End' ||
      named === 'PageUp' ||
      named === 'PageDown' ||
      named === 'ArrowUp' ||
      named === 'ArrowDown' ||
      named === 'ArrowLeft' ||
      named === 'ArrowRight'
    ) {
      return named;
    }
  }

  // Fallback to physical code for Option/Alt-composed non-ASCII characters (e.g. macOS Option+Shift+F -> "Ï")
  if (e.code) {
    if (/^Key[A-Z]$/.test(e.code)) {
      return e.code.slice(3);
    }
    if (/^Digit[0-9]$/.test(e.code)) {
      return e.code.slice(5);
    }
    if (/^F([1-9]|1[0-2])$/.test(e.code)) {
      return e.code;
    }
    if (CODE_TO_KEY[e.code]) {
      return CODE_TO_KEY[e.code];
    }
  }

  return null;
}

/**
 * Converts a browser KeyboardEvent into a canonical binding string (e.g. "Mod+Shift+N", "F5").
 * Returns null if the event is a lone modifier press or Escape without modifiers.
 */
export function keybindingFromKeyboardEvent(e: KeyboardEvent, isMac: boolean = isMacPlatform()): string | null {
  const key = extractEventKey(e);
  if (!key) return null;

  const hasMod = isMac ? e.metaKey : e.ctrlKey;
  const hasSecondaryCtrl = isMac && e.ctrlKey;
  const hasAlt = e.altKey;
  const hasShift = e.shiftKey;

  if (key === 'Escape' && !hasMod && !hasAlt && !hasShift && !hasSecondaryCtrl) {
    return null;
  }

  const parts: string[] = [];
  if (hasMod || hasSecondaryCtrl) parts.push('Mod');
  if (hasAlt) parts.push('Alt');
  if (hasShift) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

export function matchesKeybinding(
  e: KeyboardEvent,
  binding: string,
  isMac: boolean = isMacPlatform()
): boolean {
  const normalized = normalizeKeybinding(binding);
  if (!normalized) return false;

  const eventBinding = keybindingFromKeyboardEvent(e, isMac);
  if (!eventBinding) return false;
  return eventBinding === normalized;
}

const KEY_DISPLAY_LABELS: Record<string, string> = {
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Enter: 'Enter',
  Space: 'Space',
  Escape: 'Esc',
  Backspace: 'Backspace',
  Delete: 'Del',
};

export function formatKeybinding(binding: string, isMac: boolean = isMacPlatform()): string {
  const normalized = normalizeKeybinding(binding);
  if (!normalized) return '';

  const parts = normalized.split('+').map((part) => {
    if (part === 'Mod') return isMac ? '⌘' : 'Ctrl';
    if (part === 'Alt') return isMac ? '⌥' : 'Alt';
    if (part === 'Shift') return isMac ? '⇧' : 'Shift';
    if (part === 'Enter' && isMac) return '↩';
    return KEY_DISPLAY_LABELS[part] ?? part;
  });

  return isMac ? parts.join('') : parts.join('+');
}

export function assignKeybinding(
  bindings: KeybindingsMap,
  actionId: KeybindingActionId,
  candidateBinding: string
): { next: KeybindingsMap; clearedActionId: KeybindingActionId | null } {
  const normalized = candidateBinding.trim() === '' ? '' : normalizeKeybinding(candidateBinding);
  const next: KeybindingsMap = { ...bindings };
  let clearedActionId: KeybindingActionId | null = null;

  if (normalized) {
    for (const def of KEYBINDING_DEFINITIONS) {
      if (def.id === actionId) continue;
      if (normalizeKeybinding(next[def.id]) === normalized) {
        next[def.id] = '';
        if (clearedActionId === null) {
          clearedActionId = def.id;
        }
      }
    }
  }

  next[actionId] = normalized;
  return { next, clearedActionId };
}

export function loadStoredKeybindings(): KeybindingsMap {
  const result: KeybindingsMap = { ...DEFAULT_KEYBINDINGS };
  try {
    if (typeof window === 'undefined' || !window.localStorage) return result;
    const raw = window.localStorage.getItem(KEYBINDINGS_STORAGE_KEY);
    if (!raw) return result;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return result;

    for (const def of KEYBINDING_DEFINITIONS) {
      if (Object.prototype.hasOwnProperty.call(parsed, def.id)) {
        const val = parsed[def.id];
        if (typeof val === 'string') {
          result[def.id] = val.trim() === '' ? '' : normalizeKeybinding(val);
        }
      }
    }

    // Deduplicate any stale duplicate bindings so only one action owns each shortcut
    const seen = new Set<string>();
    for (const def of KEYBINDING_DEFINITIONS) {
      const binding = result[def.id];
      if (!binding) continue;
      if (seen.has(binding)) {
        result[def.id] = '';
      } else {
        seen.add(binding);
      }
    }
  } catch {
    // Ignore malformed storage
  }
  return result;
}

export function saveStoredKeybindings(bindings: KeybindingsMap): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(KEYBINDINGS_STORAGE_KEY, JSON.stringify(bindings));
  } catch {
    // Ignore storage write errors
  }
}

export function findConflictingAction(
  bindings: KeybindingsMap,
  actionId: KeybindingActionId,
  candidateBinding: string
): KeybindingActionId | null {
  const normalized = normalizeKeybinding(candidateBinding);
  if (!normalized) return null;
  for (const def of KEYBINDING_DEFINITIONS) {
    if (def.id === actionId) continue;
    if (normalizeKeybinding(bindings[def.id]) === normalized) {
      return def.id;
    }
  }
  return null;
}

/**
 * Returns true when an active modal dialog (such as JsonCellModal or AppDialogHost)
 * should receive keyboard shortcuts instead of the underlying workspace.
 */
export function hasActiveModalDialog(target: EventTarget | null): boolean {
  if (typeof Element !== 'undefined' && target instanceof Element) {
    if (target.closest('[role="dialog"], [aria-modal="true"]')) {
      return true;
    }
  }
  if (typeof document !== 'undefined') {
    if (document.querySelector('[role="dialog"][aria-modal="true"]')) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves which global keybinding action (if any) should handle a KeyboardEvent.
 * Yields to keybinding recording, active modal dialogs, and plain text inputs.
 */
export function resolveGlobalShortcutAction(
  e: KeyboardEvent,
  bindings: KeybindingsMap,
  options?: {
    hasActiveDialog?: boolean;
    hasActiveTab?: boolean;
    isMac?: boolean;
  }
): KeybindingActionId | null {
  if (isRecordingKeybinding()) return null;
  if (options?.hasActiveDialog || hasActiveModalDialog(e.target)) return null;

  const hasModifier = e.ctrlKey || e.metaKey || e.altKey;
  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(e.key);
  const isMac = options?.isMac ?? isMacPlatform();

  for (const def of KEYBINDING_DEFINITIONS) {
    const binding = bindings[def.id];
    if (!binding) continue;
    if (!matchesKeybinding(e, binding, isMac)) continue;

    // Don't hijack plain unmodified non-function keys while typing in an input or Monaco
    if (
      !hasModifier &&
      !isFunctionKey &&
      (isPlainTextInputTarget(e.target) ||
        (typeof Element !== 'undefined' &&
          e.target instanceof Element &&
          Boolean(e.target.closest('.monaco-editor'))))
    ) {
      continue;
    }

    if (def.id === 'file-close-tab' && options?.hasActiveTab === false) {
      continue;
    }

    return def.id;
  }

  return null;
}

/**
 * Returns true if the event target is an editable input/textarea/select outside Monaco
 * where plain unmodified keys (or single letters) should not be hijacked.
 */
export function isPlainTextInputTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  if (target.closest('.monaco-editor')) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}
