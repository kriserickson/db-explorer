import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Keyboard,
  KeyRound,
  Maximize2,
  Minimize2,
  PlugZap,
  RefreshCw,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type { AiExposureMode, AiModelInfo } from '../api/types';
import type { AppearanceMode, ColorTheme } from '../utils/appearance';
import { type SettingsTab, type SqlFilesViewMode, useWorkspaceStore } from '../store/useWorkspaceStore';
import { checkForAppUpdate } from '../utils/updater';
import { FlatSelect } from './FlatSelect';
import { KeybindingsSettingsPanel } from './KeybindingsSettingsPanel';
import { ModelCombobox } from './ModelCombobox';

interface ProviderPreset {
  label: string;
  description: string;
  baseUrl: string;
  needsKey: boolean;
}

export const AI_PROVIDER_PRESETS: Record<string, ProviderPreset> = {
  openai: {
    label: 'OpenAI',
    description: 'Uses OpenAI Responses API (/v1/responses) with tool calling',
    baseUrl: 'https://api.openai.com/v1',
    needsKey: true,
  },
  anthropic: {
    label: 'Anthropic (Claude)',
    description: 'Claude API (/v1/messages)',
    baseUrl: 'https://api.anthropic.com/v1',
    needsKey: true,
  },
  gemini: {
    label: 'Google Gemini',
    description: 'Google Generative Language API (/v1beta)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    needsKey: true,
  },
  openrouter: {
    label: 'OpenRouter',
    description: 'Unified API for Claude, GPT, Gemini, DeepSeek, Llama & more',
    baseUrl: 'https://openrouter.ai/api/v1',
    needsKey: true,
  },
  custom: {
    label: 'OpenAI-Compatible (Ollama / LM Studio / Custom)',
    description: 'Any local or self-hosted OpenAI-compatible server',
    baseUrl: 'http://localhost:11434/v1',
    needsKey: false,
  },
};

const LOCAL_ENDPOINT_SHORTCUTS = [
  { label: 'Ollama (11434)', url: 'http://localhost:11434/v1' },
  { label: 'LM Studio (1234)', url: 'http://localhost:1234/v1' },
  { label: 'vLLM (8000)', url: 'http://localhost:8000/v1' },
];

const SETTINGS_SIZE_STORAGE_KEY = 'dbexplorer.settingsModalSize';
const DEFAULT_SETTINGS_SIZE = { width: 768, height: 580 };
const MIN_SETTINGS_WIDTH = 540;
const MIN_SETTINGS_HEIGHT = 400;

function readSavedSettingsSize(): { width: number; height: number } {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_SETTINGS_SIZE;
    const raw = window.localStorage.getItem(SETTINGS_SIZE_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS_SIZE;
    const parsed = JSON.parse(raw) as { width?: unknown; height?: unknown };
    if (typeof parsed.width === 'number' && typeof parsed.height === 'number') {
      return { width: parsed.width, height: parsed.height };
    }
  } catch {
    // Ignore storage read errors
  }
  return DEFAULT_SETTINGS_SIZE;
}

function clampSettingsSize(width: number, height: number): { width: number; height: number } {
  const maxW = typeof window !== 'undefined' ? Math.max(MIN_SETTINGS_WIDTH, window.innerWidth - 32) : 1400;
  const maxH = typeof window !== 'undefined' ? Math.max(MIN_SETTINGS_HEIGHT, window.innerHeight - 32) : 900;
  return {
    width: Math.max(MIN_SETTINGS_WIDTH, Math.min(maxW, Math.round(width))),
    height: Math.max(MIN_SETTINGS_HEIGHT, Math.min(maxH, Math.round(height))),
  };
}

type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

function normalizeOrigin(url: string): string | null {
  try {
    return new URL(url.trim()).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function SettingsModal({ appVersion }: { appVersion: string }) {
  const {
    showSettingsModal,
    settingsTab,
    openSettingsModal,
    closeSettingsModal,
    sqlFilesViewMode,
    appearanceMode,
    colorTheme,
    setAppearance,
    editorFontSize,
    editorWordWrap,
    editorMinimap,
    tablesCollapsedByDefault,
    aiExposureMode,
    setSqlFilesViewMode,
    setEditorSettings,
    setAiExposureMode,
    setAiEndpointScopeKey,
    setStatusMessage,
  } = useWorkspaceStore();

  const [provider, setProvider] = useState('openai');
  const [baseUrl, setBaseUrl] = useState(AI_PROVIDER_PRESETS.openai.baseUrl);
  const [model, setModel] = useState('');
  const [hasApiKey, setHasApiKey] = useState(false);
  const [apiKeyUnreadable, setApiKeyUnreadable] = useState(false);
  const [boundProvider, setBoundProvider] = useState('openai');
  const [boundOrigin, setBoundOrigin] = useState<string | null>(normalizeOrigin(AI_PROVIDER_PRESETS.openai.baseUrl));
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [testingAi, setTestingAi] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<{
    ok: boolean;
    message: string;
    replyPreview?: string | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  // Resizable modal dimensions
  const [modalSize, setModalSize] = useState<{ width: number; height: number }>(() => {
    const saved = readSavedSettingsSize();
    return clampSettingsSize(saved.width, saved.height);
  });
  const [isMaximized, setIsMaximized] = useState(false);

  // Dynamic model catalog state (user refreshes explicitly; never shows a hardcoded default list)
  const [models, setModels] = useState<AiModelInfo[]>([]);
  const [modelsSource, setModelsSource] = useState<string>('none');
  const [modelsWarning, setModelsWarning] = useState<string | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const modelsRequestSeqRef = useRef(0);
  const modelsAbortRef = useRef<AbortController | null>(null);
  const activeModelTargetRef = useRef<{ provider: string; baseUrl: string }>({
    provider: 'openai',
    baseUrl: AI_PROVIDER_PRESETS.openai.baseUrl,
  });

  // Updater state for General tab
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  const fetchModels = useCallback(async (targetProvider: string, targetBaseUrl: string, targetApiKey?: string) => {
    const normalizedUrl = targetBaseUrl.trim();
    const requestId = ++modelsRequestSeqRef.current;
    activeModelTargetRef.current = { provider: targetProvider, baseUrl: normalizedUrl };

    modelsAbortRef.current?.abort();
    const controller = new AbortController();
    modelsAbortRef.current = controller;

    setLoadingModels(true);
    try {
      const res = await api.listAiModels(
        {
          provider: targetProvider,
          baseUrl: normalizedUrl || null,
          apiKey: targetApiKey?.trim() || null,
        },
        controller.signal
      );
      if (
        modelsRequestSeqRef.current !== requestId ||
        activeModelTargetRef.current.provider !== targetProvider ||
        activeModelTargetRef.current.baseUrl !== normalizedUrl
      ) {
        return;
      }
      setModels(res.models);
      setModelsSource(res.source);
      setModelsWarning(res.warning ?? null);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return;
      if (
        modelsRequestSeqRef.current !== requestId ||
        activeModelTargetRef.current.provider !== targetProvider ||
        activeModelTargetRef.current.baseUrl !== normalizedUrl
      ) {
        return;
      }
      setModelsWarning(err instanceof Error ? err.message : String(err));
    } finally {
      if (modelsRequestSeqRef.current === requestId) {
        setLoadingModels(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!showSettingsModal) {
      modelsRequestSeqRef.current += 1;
      modelsAbortRef.current?.abort();
      modelsAbortRef.current = null;
      return;
    }
    setError(null);
    setSavedNotice(null);
    setAiTestResult(null);
    setApiKeyInput('');
    setModels([]);
    setModelsSource('none');
    setModelsWarning(null);
    setModalSize((prev) => clampSettingsSize(prev.width, prev.height));

    let active = true;

    void (async () => {
      try {
        const res = await api.getAiSettings();
        if (!active) return;
        // Migrate legacy "ollama" provider seamlessly into OpenAI-Compatible ("custom")
        const rawProvider = (res.provider || 'openai').toLowerCase();
        const normalizedProvider = rawProvider === 'ollama' ? 'custom' : rawProvider;
        const effectiveProvider = AI_PROVIDER_PRESETS[normalizedProvider] ? normalizedProvider : 'custom';
        const effectiveUrl =
          res.baseUrl ||
          (rawProvider === 'ollama' ? 'http://localhost:11434/v1' : AI_PROVIDER_PRESETS[effectiveProvider].baseUrl);
        const effectiveModel = res.model || '';

        setProvider(effectiveProvider);
        setBaseUrl(effectiveUrl);
        setModel(effectiveModel);
        setHasApiKey(res.hasApiKey);
        setApiKeyUnreadable(!!res.apiKeyUnreadable);
        setBoundProvider(normalizedProvider);
        setBoundOrigin(res.boundOrigin ?? normalizeOrigin(effectiveUrl));
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      }
    })();

    return () => {
      active = false;
      modelsRequestSeqRef.current += 1;
      modelsAbortRef.current?.abort();
      modelsAbortRef.current = null;
    };
  }, [showSettingsModal, fetchModels]);

  useEffect(() => {
    if (!showSettingsModal) return;
    const onResize = () => {
      setModalSize((prev) => clampSettingsSize(prev.width, prev.height));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [showSettingsModal]);

  const startModalResize = (dir: ResizeDirection, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (isMaximized) setIsMaximized(false);
    const startX = e.clientX;
    const startY = e.clientY;
    const startSize = modalSize;
    let latestSize = startSize;

    const cursorMap: Record<ResizeDirection, string> = {
      n: 'ns-resize',
      s: 'ns-resize',
      e: 'ew-resize',
      w: 'ew-resize',
      ne: 'nesw-resize',
      sw: 'nesw-resize',
      nw: 'nwse-resize',
      se: 'nwse-resize',
    };

    const onMouseMove = (moveEvent: MouseEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      // Centered flex dialog grows equally on both sides, so 2x delta tracks the cursor 1:1
      let nextW = startSize.width;
      let nextH = startSize.height;
      if (dir.includes('e')) nextW = startSize.width + dx * 2;
      if (dir.includes('w')) nextW = startSize.width - dx * 2;
      if (dir.includes('s')) nextH = startSize.height + dy * 2;
      if (dir.includes('n')) nextH = startSize.height - dy * 2;

      latestSize = clampSettingsSize(nextW, nextH);
      setModalSize(latestSize);
    };

    const onMouseUp = () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      try {
        window.localStorage.setItem(SETTINGS_SIZE_STORAGE_KEY, JSON.stringify(latestSize));
      } catch {
        // Ignore storage write errors
      }
    };

    document.body.style.cursor = cursorMap[dir];
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  if (!showSettingsModal) return null;

  const handleProviderChange = (next: string) => {
    setProvider(next);
    setSavedNotice(null);
    setAiTestResult(null);
    modelsRequestSeqRef.current += 1;
    modelsAbortRef.current?.abort();
    setLoadingModels(false);
    setModels([]);
    setModelsSource('none');
    setModelsWarning(null);
    const preset = AI_PROVIDER_PRESETS[next];
    if (preset) {
      setBaseUrl(preset.baseUrl);
      setModel('');
    }
  };

  const handleTestAi = async () => {
    setTestingAi(true);
    setError(null);
    setAiTestResult(null);
    try {
      const res = await api.testAiConnection({
        provider,
        baseUrl: baseUrl.trim() || null,
        model: model.trim(),
        apiKey: apiKeyInput.trim() || null,
      });
      setAiTestResult({
        ok: res.success,
        message: res.message,
        replyPreview: res.replyPreview,
      });
    } catch (err) {
      setAiTestResult({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingAi(false);
    }
  };

  const currentOrigin = normalizeOrigin(baseUrl);
  const effectiveBoundProvider = boundProvider === 'ollama' ? 'custom' : boundProvider;
  const destinationChanged =
    hasApiKey && (provider !== effectiveBoundProvider || (boundOrigin !== null && currentOrigin !== boundOrigin));

  const handleSaveAi = async (clearApiKey = false) => {
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const saved = await api.saveAiSettings({
        provider,
        baseUrl: baseUrl.trim() || null,
        model: model.trim() || null,
        apiKey: clearApiKey ? null : apiKeyInput.trim() || null,
        clearApiKey,
      });
      setHasApiKey(saved.hasApiKey);
      setApiKeyUnreadable(!!saved.apiKeyUnreadable);
      setBoundProvider(saved.provider);
      setBoundOrigin(saved.boundOrigin ?? normalizeOrigin(saved.baseUrl ?? ''));
      setApiKeyInput('');
      setAiEndpointScopeKey(`${saved.provider}::${saved.boundOrigin ?? saved.baseUrl ?? ''}`);
      const msg = clearApiKey
        ? 'Cleared saved AI API key from encrypted vault.'
        : saved.apiKeyUnreadable
          ? `Saved AI settings (${AI_PROVIDER_PRESETS[saved.provider]?.label ?? saved.provider} · ${saved.model ?? 'no model selected'}), but the saved API key still could not be decrypted. Re-enter your key or select Remove Saved Key.`
          : `Saved AI settings (${AI_PROVIDER_PRESETS[saved.provider]?.label ?? saved.provider} · ${saved.model ?? 'no model selected'}).`;
      setStatusMessage(msg);
      setSavedNotice(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCheckUpdates = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      await checkForAppUpdate(setStatusMessage, appVersion);
    } finally {
      setCheckingUpdate(false);
    }
  };

  const preset = AI_PROVIDER_PRESETS[provider] ?? AI_PROVIDER_PRESETS.custom;

  const navItems: { id: SettingsTab; label: string; icon: React.ReactNode }[] = [
    { id: 'general', label: 'General', icon: <SlidersHorizontal className="h-3.5 w-3.5" /> },
    { id: 'keybindings', label: 'Keybindings', icon: <Keyboard className="h-3.5 w-3.5" /> },
    { id: 'ai', label: 'AI Assistant', icon: <Sparkles className="h-3.5 w-3.5" /> },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      onClick={closeSettingsModal}
    >
      <div
        style={
          isMaximized
            ? { width: '94vw', height: '90vh' }
            : { width: `${modalSize.width}px`, height: `${modalSize.height}px` }
        }
        className="relative flex max-h-[94vh] max-w-[96vw] flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 text-xs shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') closeSettingsModal();
        }}
      >
        {/* Edge & Corner Resize Handles */}
        <div
          onMouseDown={(e) => startModalResize('n', e)}
          className="absolute top-0 right-2 left-2 z-20 h-1.5 cursor-ns-resize"
        />
        <div
          onMouseDown={(e) => startModalResize('s', e)}
          className="absolute right-2 bottom-0 left-2 z-20 h-1.5 cursor-ns-resize"
        />
        <div
          onMouseDown={(e) => startModalResize('e', e)}
          className="absolute top-2 right-0 bottom-2 z-20 w-1.5 cursor-ew-resize"
        />
        <div
          onMouseDown={(e) => startModalResize('w', e)}
          className="absolute top-2 bottom-2 left-0 z-20 w-1.5 cursor-ew-resize"
        />
        <div
          onMouseDown={(e) => startModalResize('nw', e)}
          className="absolute top-0 left-0 z-30 h-3 w-3 cursor-nwse-resize"
        />
        <div
          onMouseDown={(e) => startModalResize('ne', e)}
          className="absolute top-0 right-0 z-30 h-3 w-3 cursor-nesw-resize"
        />
        <div
          onMouseDown={(e) => startModalResize('sw', e)}
          className="absolute bottom-0 left-0 z-30 h-3 w-3 cursor-nesw-resize"
        />
        <div
          onMouseDown={(e) => startModalResize('se', e)}
          title="Drag to resize Settings"
          className="absolute right-0 bottom-0 z-30 flex h-4 w-4 cursor-nwse-resize items-end justify-end p-0.5 text-zinc-600 hover:text-sky-400"
        >
          <svg viewBox="0 0 10 10" className="h-2.5 w-2.5" stroke="currentColor" strokeWidth="1.2">
            <line x1="9" y1="3" x2="3" y2="9" />
            <line x1="9" y1="6.5" x2="6.5" y2="9" />
          </svg>
        </div>

        {/* Header */}
        <div
          onDoubleClick={() => setIsMaximized((v) => !v)}
          className="flex shrink-0 items-center justify-between border-b border-zinc-800 px-4 py-3 select-none"
        >
          <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
            <SlidersHorizontal className="h-4 w-4 text-sky-400" />
            Settings
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setIsMaximized((v) => !v)}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              title={isMaximized ? 'Restore Settings size' : 'Maximize Settings'}
            >
              {isMaximized ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
            <button
              onClick={closeSettingsModal}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              title="Close Settings (Esc)"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body: Left Nav + Right Content */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <nav className="w-48 shrink-0 space-y-1 border-r border-zinc-800 bg-zinc-900/40 p-2.5">
            {navItems.map((item) => {
              const active = settingsTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => openSettingsModal(item.id)}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs font-medium transition-colors ${
                    active
                      ? 'bg-sky-500/15 text-sky-300'
                      : 'text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-200'
                  }`}
                >
                  {item.icon}
                  {item.label}
                </button>
              );
            })}
          </nav>

          <div className="min-w-0 flex-1 overflow-y-auto p-5">
            {settingsTab === 'general' ? (
              <div className="space-y-6">
                <section>
                  <h3 className="mb-2 text-sm font-semibold text-zinc-100">Appearance</h3>
                  <div className="space-y-3 rounded-md border border-zinc-800 bg-zinc-900/40 p-3.5">
                    <div className="flex items-center justify-between gap-4">
                      <span className="font-medium text-zinc-200">Mode</span>
                      <FlatSelect size="sm" className="w-48 shrink-0" ariaLabel="Appearance mode"
                        value={appearanceMode} onChange={(value) => setAppearance(value as AppearanceMode, colorTheme)}
                        options={[{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} />
                    </div>
                    <div className="flex items-center justify-between gap-4">
                      <span className="font-medium text-zinc-200">Color theme</span>
                      <FlatSelect size="sm" className="w-48 shrink-0" ariaLabel="Color theme"
                        value={colorTheme} onChange={(value) => setAppearance(appearanceMode, value as ColorTheme)}
                        options={[{ value: 'blue', label: 'Blue' }, { value: 'teal', label: 'Teal' }, { value: 'violet', label: 'Violet' }]} />
                    </div>
                  </div>
                </section>
                <div>
                  <h3 className="mb-1 text-sm font-semibold text-zinc-100">Workspace &amp; Explorer</h3>
                  <p className="mb-3 text-[11px] text-zinc-500">
                    Customize how SQL files and database schemas appear in the sidebar.
                  </p>

                  <div className="space-y-3 rounded-md border border-zinc-800 bg-zinc-900/40 p-3.5">
                    <div className="flex items-center justify-between gap-4">
                      <div>
                        <div className="font-medium text-zinc-200">SQL Files View Mode</div>
                        <div className="text-[11px] text-zinc-500">
                          Choose between detailed cards with tags or a folder tree explorer.
                        </div>
                      </div>
                      <FlatSelect
                        size="sm"
                        className="w-48 shrink-0"
                        value={sqlFilesViewMode}
                        onChange={(v) => setSqlFilesViewMode(v as SqlFilesViewMode)}
                        options={[
                          { value: 'list', label: 'Detailed List (Cards)' },
                          { value: 'tree', label: 'Explorer Treeview' },
                        ]}
                      />
                    </div>

                    <div className="border-t border-zinc-800/80 pt-3">
                      <label className="flex cursor-pointer items-center justify-between gap-4">
                        <div>
                          <div className="font-medium text-zinc-200">Collapse Schema Tables by Default</div>
                          <div className="text-[11px] text-zinc-500">
                            Hide table columns until expanded (recommended for databases with many tables).
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={tablesCollapsedByDefault}
                          onChange={(e) => setEditorSettings({ tablesCollapsedByDefault: e.target.checked })}
                          className="h-4 w-4 accent-sky-500"
                        />
                      </label>
                    </div>
                  </div>
                </div>

                <div>
                  <h3 className="mb-1 text-sm font-semibold text-zinc-100">SQL Editor</h3>
                  <p className="mb-3 text-[11px] text-zinc-500">
                    Changes apply immediately to all open SQL editor tabs.
                  </p>

                  <div className="space-y-3 rounded-md border border-zinc-800 bg-zinc-900/40 p-3.5">
                    <div className="flex items-center justify-between gap-4">
                      <div>
                        <div className="font-medium text-zinc-200">Font Size</div>
                        <div className="text-[11px] text-zinc-500">Monaco SQL editor font size in pixels.</div>
                      </div>
                      <FlatSelect
                        size="sm"
                        className="w-28 shrink-0"
                        value={String(editorFontSize)}
                        onChange={(v) => setEditorSettings({ editorFontSize: Number(v) })}
                        options={[11, 12, 13, 14, 15, 16, 18].map((n) => ({ value: String(n), label: `${n} px` }))}
                      />
                    </div>

                    <div className="border-t border-zinc-800/80 pt-3">
                      <label className="flex cursor-pointer items-center justify-between gap-4">
                        <div>
                          <div className="font-medium text-zinc-200">Word Wrap</div>
                          <div className="text-[11px] text-zinc-500">Wrap long SQL lines instead of scrolling horizontally.</div>
                        </div>
                        <input
                          type="checkbox"
                          checked={editorWordWrap}
                          onChange={(e) => setEditorSettings({ editorWordWrap: e.target.checked })}
                          className="h-4 w-4 accent-sky-500"
                        />
                      </label>
                    </div>

                    <div className="border-t border-zinc-800/80 pt-3">
                      <label className="flex cursor-pointer items-center justify-between gap-4">
                        <div>
                          <div className="font-medium text-zinc-200">Show Minimap</div>
                          <div className="text-[11px] text-zinc-500">Display the code overview rail on the right of the editor.</div>
                        </div>
                        <input
                          type="checkbox"
                          checked={editorMinimap}
                          onChange={(e) => setEditorSettings({ editorMinimap: e.target.checked })}
                          className="h-4 w-4 accent-sky-500"
                        />
                      </label>
                    </div>
                  </div>
                </div>

                <div>
                  <h3 className="mb-1 text-sm font-semibold text-zinc-100">Application</h3>
                  <div className="flex items-center justify-between rounded-md border border-zinc-800 bg-zinc-900/40 p-3.5">
                    <div>
                      <div className="font-medium text-zinc-200">DB Explorer v{appVersion}</div>
                    </div>
                    <button
                      type="button"
                      disabled={checkingUpdate}
                      onClick={() => void handleCheckUpdates()}
                      className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
                      {checkingUpdate ? 'Checking…' : 'Check for Updates'}
                    </button>
                  </div>
                </div>
              </div>
            ) : settingsTab === 'keybindings' ? (
              <KeybindingsSettingsPanel />
            ) : (
              <div className="space-y-4">
                <div>
                  <h3 className="mb-1 text-sm font-semibold text-zinc-100">AI Assistant Provider</h3>
                  <p className="text-[11px] text-zinc-500">
                    Connect OpenAI, Anthropic, Google Gemini, OpenRouter, or any OpenAI-compatible server (such as Ollama or LM Studio).
                  </p>
                </div>

                <div>
                  <label className="mb-1 block text-zinc-400">Provider</label>
                  <FlatSelect
                    value={provider}
                    onChange={handleProviderChange}
                    options={Object.entries(AI_PROVIDER_PRESETS).map(([key, p]) => ({
                      value: key,
                      label: p.label,
                      description: p.description,
                    }))}
                  />
                </div>

                <div>
                  <label className="mb-1 block text-zinc-400">Model</label>
                  <ModelCombobox
                    value={model}
                    onChange={setModel}
                    models={models}
                    loading={loadingModels}
                    source={modelsSource}
                    warning={modelsWarning}
                    placeholder="Click Refresh to load models, or type a model ID…"
                    onRefresh={() => void fetchModels(provider, baseUrl, apiKeyInput)}
                  />
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-zinc-400">Base URL</label>
                    {provider === 'custom' && (
                      <div className="flex items-center gap-1">
                        {LOCAL_ENDPOINT_SHORTCUTS.map((sc) => (
                          <button
                            key={sc.url}
                            type="button"
                            onClick={() => {
                              setBaseUrl(sc.url);
                              setModels([]);
                              setModelsSource('none');
                              setModelsWarning(null);
                            }}
                            className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                          >
                            {sc.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <input
                    className="w-full rounded-md border border-zinc-700/80 bg-zinc-900 px-2.5 py-1.5 font-mono text-zinc-100 outline-none focus:border-sky-500"
                    value={baseUrl}
                    onChange={(e) => {
                      const nextUrl = e.target.value;
                      setBaseUrl(nextUrl);
                      activeModelTargetRef.current = { provider, baseUrl: nextUrl.trim() };
                      modelsRequestSeqRef.current += 1;
                      modelsAbortRef.current?.abort();
                      setLoadingModels(false);
                    }}
                    placeholder={preset.baseUrl}
                  />
                </div>

                <div className="rounded-md border border-zinc-800 bg-zinc-900/50 p-3">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-zinc-300">
                      <KeyRound className="h-3.5 w-3.5 text-emerald-400" />
                      API Key {preset.needsKey ? '' : '(optional)'}
                    </span>
                    {apiKeyUnreadable && !destinationChanged ? (
                      <span className="text-[11px] text-amber-300">Saved key could not be decrypted</span>
                    ) : hasApiKey && !destinationChanged ? (
                      <span className="flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                        <ShieldCheck className="h-3 w-3" />
                        Encrypted for {boundOrigin ?? boundProvider}
                      </span>
                    ) : (
                      <span className="text-[10px] text-zinc-500">Not stored for this endpoint</span>
                    )}
                  </div>

                  {destinationChanged && !apiKeyInput.trim() && (
                    <div className="mb-2 flex items-start gap-1.5 rounded border border-amber-800/60 bg-amber-950/30 p-2 text-[11px] text-amber-200">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                      <span>
                        Endpoint changed from <code>{effectiveBoundProvider}</code> (<code>{boundOrigin}</code>). Saving
                        without a new key clears the previous credential so it is never sent to a different provider.
                      </span>
                    </div>
                  )}

                  <input
                    type="password"
                    className="w-full rounded-md border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                    placeholder={
                      apiKeyUnreadable && !destinationChanged
                        ? 'Re-enter your API key and save…'
                        : hasApiKey && !destinationChanged
                        ? 'Leave blank to keep existing encrypted key…'
                        : preset.needsKey
                          ? 'Paste API key…'
                          : 'Paste API key (optional for local Ollama / LM Studio)…'
                    }
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                  />

                  {hasApiKey && !destinationChanged && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handleSaveAi(true)}
                      className="mt-2 flex items-center gap-1 text-[11px] text-red-400 hover:text-red-300"
                    >
                      <Trash2 className="h-3 w-3" />
                      Remove Saved Key
                    </button>
                  )}
                </div>

                <div>
                  <label className="mb-1 flex items-center gap-1.5 text-zinc-400">
                    <Shield className="h-3.5 w-3.5 text-emerald-400" />
                    Context Exposure Tier
                  </label>
                  <FlatSelect
                    value={aiExposureMode}
                    onChange={(v) => setAiExposureMode(v as AiExposureMode)}
                    options={[
                      { value: 'SchemaOnly', label: '1. Schema Only (Zero Row Data)' },
                      { value: 'SchemaAndDiagnostics', label: '2. Schema + SQL Errors / Plans' },
                      { value: 'ReadOnlySampling', label: '3. Read-Only Sampling (Approval Required)' },
                    ]}
                  />
                </div>

                {error && (
                  <div className="rounded border border-red-800/60 bg-red-950/30 p-2 text-red-300">{error}</div>
                )}
                {aiTestResult && (
                  <div
                    className={`flex items-start gap-2 rounded border p-2.5 ${
                      aiTestResult.ok
                        ? 'border-emerald-800/70 bg-emerald-950/35 text-emerald-300'
                        : 'border-red-800/60 bg-red-950/30 text-red-300'
                    }`}
                  >
                    {aiTestResult.ok ? (
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    ) : (
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
                    )}
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-medium">{aiTestResult.message}</div>
                      {aiTestResult.replyPreview && (
                        <div className="text-[11px] text-emerald-200/90">
                          Response to &ldquo;Hi&rdquo;: <span className="font-mono">{aiTestResult.replyPreview}</span>
                        </div>
                      )}
                    </div>
                  </div>
                )}
                {savedNotice && !error && (
                  <div
                    className={`rounded border p-2 ${
                      apiKeyUnreadable && !destinationChanged
                        ? 'border-amber-800/60 bg-amber-950/30 text-amber-200'
                        : 'border-emerald-800/60 bg-emerald-950/30 text-emerald-300'
                    }`}
                  >
                    {savedNotice}
                  </div>
                )}

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={testingAi || saving}
                    onClick={() => void handleTestAi()}
                    className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                    title='Send a quick "Hi" test message to verify this provider, URL, model, and API key'
                  >
                    <PlugZap className={`h-3.5 w-3.5 text-sky-400 ${testingAi ? 'animate-pulse' : ''}`} />
                    {testingAi ? 'Testing…' : 'Test AI'}
                  </button>
                  <button
                    type="button"
                    disabled={saving || testingAi}
                    onClick={() => void handleSaveAi(false)}
                    className="rounded bg-sky-600 px-3.5 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-50"
                  >
                    {saving ? 'Saving…' : 'Save AI Settings'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-zinc-800 px-4 py-2.5 text-[11px] text-zinc-500">
          <span>General preferences save automatically · Shortcut: Ctrl/Cmd+,</span>
          <button
            type="button"
            onClick={closeSettingsModal}
            className="rounded border border-zinc-700 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
