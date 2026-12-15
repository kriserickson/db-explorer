import Editor from '@monaco-editor/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Braces,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  ListTree,
  Lock,
  Minimize2,
  Sparkles,
  WrapText,
  X,
} from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useColorMode } from '../utils/appearance';
import {
  compactJsonForSave,
  formatByteSize,
  formatJsonForView,
  parseJsonText,
  summarizeJsonValue,
} from '../utils/jsonCell';
import { JsonTreeView } from './JsonTreeView';

export interface JsonCellModalProps {
  colName: string;
  dataTypeName: string;
  isJsonColumn: boolean;
  readOnly: boolean;
  allowNull: boolean;
  initialValue: unknown;
  saveLabel?: string;
  onClose: () => void;
  onSave?: (nextValue: unknown) => void;
}

export function JsonCellModal({
  colName,
  dataTypeName,
  isJsonColumn,
  readOnly,
  allowNull,
  initialValue,
  saveLabel = 'Stage Value',
  onClose,
  onSave,
}: JsonCellModalProps) {
  const editorTheme = useColorMode() === 'dark' ? 'vs-dark' : 'light';
  const editorFontSize = useWorkspaceStore((s) => s.editorFontSize);
  const setStatusMessage = useWorkspaceStore((s) => s.setStatusMessage);

  const initialNull = initialValue === null || initialValue === undefined;
  const initialFormatted = useMemo(() => {
    if (initialNull) return '';
    return formatJsonForView(String(initialValue), 2).text;
  }, [initialNull, initialValue]);

  const [draft, setDraft] = useState(initialFormatted);
  const [isNull, setIsNull] = useState(initialNull);
  const [viewMode, setViewMode] = useState<'code' | 'tree'>('code');
  const [wordWrap, setWordWrap] = useState(true);
  const [plainTextFallback, setPlainTextFallback] = useState(false);
  const [copiedAction, setCopiedAction] = useState<'pretty' | 'minified' | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const validation = useMemo(() => {
    if (isNull) return null;
    return parseJsonText(draft, 2);
  }, [draft, isNull]);

  const mustBeValidJson = isJsonColumn || !plainTextFallback;
  const canSave = !readOnly && Boolean(onSave) && (isNull || !mustBeValidJson || Boolean(validation?.ok));

  const handleSave = useCallback(() => {
    if (readOnly || !onSave) return;
    if (isNull) {
      onSave(null);
      onClose();
      return;
    }
    if (!mustBeValidJson) {
      onSave(draft);
      onClose();
      return;
    }
    const compacted = compactJsonForSave(draft);
    if (!compacted.ok) {
      setSubmitError(compacted.error);
      return;
    }
    onSave(compacted.value);
    onClose();
  }, [draft, isNull, mustBeValidJson, onClose, onSave, readOnly]);

  const handleFormat = useCallback(() => {
    if (readOnly || isNull) return;
    const parsed = parseJsonText(draft, 2);
    if (parsed.ok) {
      setDraft(parsed.pretty);
      setSubmitError(null);
    }
  }, [draft, isNull, readOnly]);

  const handleMinifyInEditor = useCallback(() => {
    if (readOnly || isNull) return;
    const parsed = parseJsonText(draft, 2);
    if (parsed.ok) {
      setDraft(parsed.minified);
      setSubmitError(null);
    }
  }, [draft, isNull, readOnly]);

  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;
  const handleFormatRef = useRef(handleFormat);
  handleFormatRef.current = handleFormat;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        if (document.activeElement instanceof Element && document.activeElement.closest('.find-widget')) {
          return;
        }
        event.preventDefault();
        onClose();
      } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !readOnly) {
        event.preventDefault();
        handleSaveRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, readOnly]);

  const handleCopy = (mode: 'pretty' | 'minified') => {
    if (isNull) return;
    const text = validation?.ok
      ? mode === 'pretty'
        ? validation.pretty
        : validation.minified
      : draft;
    void navigator.clipboard?.writeText(text);
    setCopiedAction(mode);
    setStatusMessage(
      mode === 'pretty' ? `Copied formatted JSON from ${colName}` : `Copied minified JSON from ${colName}`
    );
    window.setTimeout(() => {
      setCopiedAction((current) => (current === mode ? null : current));
    }, 1400);
  };

  const title = readOnly ? `JSON Viewer: ${colName}` : `JSON Editor: ${colName}`;

  const errorText = submitError ?? (!isNull && validation && !validation.ok ? validation.error : null);
  const errorLocation =
    !isNull && validation && !validation.ok && validation.line
      ? `Line ${validation.line}${validation.column ? `, Col ${validation.column}` : ''}`
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex h-[min(78vh,680px)] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 text-xs shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-900 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <Braces className="h-4 w-4 shrink-0 text-sky-400" />
            <span className="truncate font-mono text-sm font-medium text-zinc-100">{colName}</span>
            <span className="shrink-0 rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
              {dataTypeName}
            </span>
            {readOnly && (
              <span className="flex shrink-0 items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-300">
                <Lock className="h-2.5 w-2.5" />
                Read-only
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <div className="flex rounded border border-zinc-700 bg-zinc-950 p-0.5" role="tablist" aria-label="JSON view mode">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'code'}
                onClick={() => setViewMode('code')}
                className={`flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium transition ${
                  viewMode === 'code'
                    ? 'bg-sky-600 text-white'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                <Code2 className="h-3 w-3" />
                {readOnly ? 'Formatted' : 'Editor'}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'tree'}
                onClick={() => setViewMode('tree')}
                className={`flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium transition ${
                  viewMode === 'tree'
                    ? 'bg-sky-600 text-white'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                <ListTree className="h-3 w-3" />
                Tree
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close JSON dialog"
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/50 px-4 py-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {!readOnly && !isNull && (
              <>
                <button
                  type="button"
                  onClick={handleFormat}
                  disabled={!validation?.ok}
                  className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                  title="Pretty-print JSON (Alt+Shift+F)"
                >
                  <Sparkles className="h-3 w-3 text-sky-400" />
                  Format
                </button>
                <button
                  type="button"
                  onClick={handleMinifyInEditor}
                  disabled={!validation?.ok}
                  className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
                  title="Compact JSON in editor"
                >
                  <Minimize2 className="h-3 w-3" />
                  Compact
                </button>
                {draft.trim() === '' && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setDraft('{\n  \n}');
                        setSubmitError(null);
                      }}
                      className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-[11px] text-sky-300 hover:bg-zinc-800"
                      title="Insert empty JSON object"
                    >
                      {'{ }'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDraft('[\n  \n]');
                        setSubmitError(null);
                      }}
                      className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-[11px] text-sky-300 hover:bg-zinc-800"
                      title="Insert empty JSON array"
                    >
                      {'[ ]'}
                    </button>
                  </>
                )}
              </>
            )}

            {viewMode === 'code' && !isNull && (
              <button
                type="button"
                onClick={() => setWordWrap((w) => !w)}
                className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${
                  wordWrap
                    ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                    : 'border-zinc-700 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                }`}
                title="Toggle word wrap"
              >
                <WrapText className="h-3 w-3" />
                Wrap
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {!isNull && (
              <>
                <button
                  type="button"
                  onClick={() => handleCopy('pretty')}
                  className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
                  title="Copy pretty-printed JSON"
                >
                  {copiedAction === 'pretty' ? (
                    <Check className="h-3 w-3 text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  Copy Pretty
                </button>
                <button
                  type="button"
                  onClick={() => handleCopy('minified')}
                  className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
                  title="Copy compact JSON without extra spacing"
                >
                  {copiedAction === 'minified' ? (
                    <Check className="h-3 w-3 text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  Copy Minified
                </button>
              </>
            )}
          </div>
        </div>

        {/* Main Content */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          {isNull ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 bg-zinc-950 p-6 text-zinc-400">
              <span className="rounded bg-amber-500/15 px-3 py-1 font-mono text-sm italic text-amber-300">
                SQL NULL
              </span>
              {!readOnly && (
                <p className="text-[11px] text-zinc-500">
                  Uncheck &ldquo;Set value to SQL NULL&rdquo; below to enter JSON.
                </p>
              )}
            </div>
          ) : viewMode === 'tree' ? (
            validation?.ok ? (
              <JsonTreeView
                value={validation.value}
                onCopyFeedback={(msg) => setStatusMessage(msg)}
              />
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <AlertCircle className="h-6 w-6 text-red-400" />
                <div className="space-y-1">
                  <div className="text-sm font-medium text-zinc-200">Unable to render JSON tree</div>
                  <div className="max-w-md font-mono text-[11px] text-red-300">{errorText}</div>
                </div>
                <button
                  type="button"
                  onClick={() => setViewMode('code')}
                  className="rounded border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  Switch to {readOnly ? 'Formatted' : 'Editor'} view
                </button>
              </div>
            )
          ) : (
            <div className="min-h-0 flex-1">
              <Editor
                height="100%"
                language="json"
                theme={editorTheme}
                value={draft}
                onChange={(nextVal) => {
                  if (readOnly) return;
                  setDraft(nextVal ?? '');
                  setSubmitError(null);
                }}
                loading={
                  <div className="flex h-full items-center justify-center bg-zinc-950 text-xs text-zinc-500">
                    Loading JSON {readOnly ? 'viewer' : 'editor'}…
                  </div>
                }
                onMount={(editor, monaco) => {
                  if (!readOnly) {
                    editor.focus();
                    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
                      handleSaveRef.current();
                    });
                    editor.addAction({
                      id: 'dbexplorer.formatJsonCell',
                      label: 'Format JSON',
                      keybindings: [monaco.KeyMod.Alt | monaco.KeyMod.Shift | monaco.KeyCode.KeyF],
                      run: () => {
                        handleFormatRef.current();
                      },
                    });
                  }
                }}
                options={{
                  ariaLabel: readOnly ? 'JSON viewer' : 'JSON editor',
                  contextmenu: false,
                  readOnly,
                  domReadOnly: readOnly,
                  minimap: { enabled: false },
                  fontSize: editorFontSize,
                  wordWrap: wordWrap ? 'on' : 'off',
                  tabSize: 2,
                  insertSpaces: true,
                  formatOnPaste: true,
                  folding: true,
                  bracketPairColorization: { enabled: true },
                  lineNumbersMinChars: 3,
                  scrollBeyondLastLine: false,
                  automaticLayout: true,
                  padding: { top: 10, bottom: 10 },
                }}
              />
            </div>
          )}
        </div>

        {/* Live Status & Validation Bar */}
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 bg-zinc-900/60 px-4 py-1.5 text-[11px]"
        >
          {isNull ? (
            <span className="font-mono text-amber-300">NULL value</span>
          ) : validation?.ok ? (
            <div className="flex flex-wrap items-center gap-2.5 text-zinc-400">
              <span className="flex items-center gap-1 font-medium text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Valid JSON
              </span>
              <span>{summarizeJsonValue(validation.value)}</span>
              <span className="text-zinc-600">·</span>
              <span className="font-mono text-zinc-400">
                View: {formatByteSize(validation.pretty)} → Saved (minified): {formatByteSize(validation.minified)}
              </span>
            </div>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5 text-red-300">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-red-400" />
              <span className="truncate font-mono">
                {errorLocation ? `${errorLocation}: ` : ''}
                {errorText}
              </span>
            </div>
          )}

          {!readOnly && !isNull && mustBeValidJson && validation?.ok && (
            <span className="text-zinc-500">Saved without extra spacing</span>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 bg-zinc-900 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-4">
            {readOnly ? (
              <span className="text-zinc-500">Pretty-printed for viewing. Result set is read-only.</span>
            ) : (
              <>
                {allowNull ? (
                  <label className="flex cursor-pointer items-center gap-2 text-zinc-300">
                    <input
                      type="checkbox"
                      checked={isNull}
                      onChange={(e) => {
                        setIsNull(e.target.checked);
                        setSubmitError(null);
                      }}
                    />
                    Set value to SQL <code className="text-amber-300">NULL</code>
                  </label>
                ) : (
                  <span className="text-zinc-500">Column is NOT NULL</span>
                )}

                {!isJsonColumn && !isNull && (
                  <label
                    className="flex cursor-pointer items-center gap-1.5 text-zinc-400 hover:text-zinc-200"
                    title="Save raw text as-is instead of validating and compacting as JSON"
                  >
                    <input
                      type="checkbox"
                      checked={plainTextFallback}
                      onChange={(e) => {
                        setPlainTextFallback(e.target.checked);
                        setSubmitError(null);
                      }}
                    />
                    Save as plain text
                  </label>
                )}
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded border border-zinc-700 px-3 py-1 text-zinc-300 hover:bg-zinc-800"
            >
              {readOnly ? 'Close' : 'Cancel'}
            </button>
            {!readOnly && onSave && (
              <button
                type="button"
                disabled={!canSave}
                onClick={handleSave}
                className="rounded bg-sky-600 px-3 py-1 font-medium text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {saveLabel}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
