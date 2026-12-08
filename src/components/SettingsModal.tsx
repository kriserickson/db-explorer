import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  KeyRound,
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
import { type SettingsTab, type SqlFilesViewMode, useWorkspaceStore } from '../store/useWorkspaceStore';
import { checkForAppUpdate, isAppUpdaterAvailable } from '../utils/updater';
import { FlatSelect } from './FlatSelect';
import { ModelCombobox } from './ModelCombobox';

interface ProviderPreset {
  label: string;
  description: string;
  baseUrl: string;
  defaultModel: string;
  needsKey: boolean;
}

export const AI_PROVIDER_PRESETS: Record<string, ProviderPreset> = {
  openai: {
    label: 'OpenAI',
    description: 'GPT-5, GPT-4.1, GPT-4o, o3 / o4-mini',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1-mini',
    needsKey: true,
  },
  anthropic: {
    label: 'Anthropic (Claude)',
    description: 'Claude Sonnet 4.5, Opus 4.1, Haiku',
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    needsKey: true,
  },
  gemini: {
    label: 'Google Gemini',
    description: 'Gemini 2.5 Pro, 2.5 Flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
    needsKey: true,
  },
  openrouter: {
    label: 'OpenRouter',
    description: 'Unified API for Claude, GPT, Gemini, DeepSeek, Llama & more',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    needsKey: true,
  },
  custom: {
    label: 'OpenAI-Compatible (Ollama / LM Studio / Custom)',
    description: 'Any local or self-hosted OpenAI-compatible server',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'llama3.2',
    needsKey: false,
  },
};

const LOCAL_ENDPOINT_SHORTCUTS = [
  { label: 'Ollama (11434)', url: 'http://localhost:11434/v1' },
  { label: 'LM Studio (1234)', url: 'http://localhost:1234/v1' },
  { label: 'vLLM (8000)', url: 'http://localhost:8000/v1' },
];

function normalizeOrigin(url: string): string | null {
  try {
    return new URL(url.trim()).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function SettingsModal() {
  const {
    showSettingsModal,
    settingsTab,
    openSettingsModal,
    closeSettingsModal,
    sqlFilesViewMode,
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
  const [model, setModel] = useState(AI_PROVIDER_PRESETS.openai.defaultModel);
  const [hasApiKey, setHasApiKey] = useState(false);
  const [boundProvider, setBoundProvider] = useState('openai');
  const [boundOrigin, setBoundOrigin] = useState<string | null>(normalizeOrigin(AI_PROVIDER_PRESETS.openai.baseUrl));
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  // Dynamic model catalog state (sequence + abort guard prevents stale responses overwriting newer provider selections)
  const [models, setModels] = useState<AiModelInfo[]>([]);
  const [modelsSource, setModelsSource] = useState<string>('curated');
  const [modelsWarning, setModelsWarning] = useState<string | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const modelsRequestSeqRef = useRef(0);
  const modelsAbortRef = useRef<AbortController | null>(null);
  const activeModelTargetRef = useRef<{ provider: string; baseUrl: string }>({
    provider: 'openai',
    baseUrl: AI_PROVIDER_PRESETS.openai.baseUrl,
  });

  // Updater state for General tab
  const [updaterAvailable, setUpdaterAvailable] = useState(false);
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
    setApiKeyInput('');

    let active = true;
    void isAppUpdaterAvailable().then((avail) => {
      if (active) setUpdaterAvailable(avail);
    });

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
        const effectiveModel = res.model || AI_PROVIDER_PRESETS[effectiveProvider].defaultModel;

        setProvider(effectiveProvider);
        setBaseUrl(effectiveUrl);
        setModel(effectiveModel);
        setHasApiKey(res.hasApiKey);
        setBoundProvider(normalizedProvider);
        setBoundOrigin(res.boundOrigin ?? normalizeOrigin(effectiveUrl));
        void fetchModels(effectiveProvider, effectiveUrl);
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

  if (!showSettingsModal) return null;

  const handleProviderChange = (next: string) => {
    setProvider(next);
    setSavedNotice(null);
    const preset = AI_PROVIDER_PRESETS[next];
    if (preset) {
      setBaseUrl(preset.baseUrl);
      setModel(preset.defaultModel);
      void fetchModels(next, preset.baseUrl, apiKeyInput);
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
      setBoundProvider(saved.provider);
      setBoundOrigin(saved.boundOrigin ?? normalizeOrigin(saved.baseUrl ?? ''));
      setApiKeyInput('');
      setAiEndpointScopeKey(`${saved.provider}::${saved.boundOrigin ?? saved.baseUrl ?? ''}`);
      const msg = clearApiKey
        ? 'Cleared saved AI API key from encrypted vault.'
        : `Saved AI settings (${AI_PROVIDER_PRESETS[saved.provider]?.label ?? saved.provider} · ${saved.model ?? 'default'}).`;
      setStatusMessage(msg);
      setSavedNotice(msg);
      void fetchModels(saved.provider, saved.baseUrl ?? baseUrl);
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
      await checkForAppUpdate(setStatusMessage);
    } finally {
      setCheckingUpdate(false);
    }
  };

  const preset = AI_PROVIDER_PRESETS[provider] ?? AI_PROVIDER_PRESETS.custom;

  const navItems: { id: SettingsTab; label: string; icon: React.ReactNode }[] = [
    { id: 'general', label: 'General', icon: <SlidersHorizontal className="h-3.5 w-3.5" /> },
    { id: 'ai', label: 'AI Assistant', icon: <Sparkles className="h-3.5 w-3.5" /> },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      onClick={closeSettingsModal}
    >
      <div
        className="flex h-[560px] max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 text-xs shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') closeSettingsModal();
        }}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
            <SlidersHorizontal className="h-4 w-4 text-sky-400" />
            Settings
          </div>
          <button
            onClick={closeSettingsModal}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            title="Close Settings (Esc)"
          >
            <X className="h-4 w-4" />
          </button>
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
                      <div className="font-medium text-zinc-200">DB Explorer v0.1.0</div>
                      <div className="text-[11px] text-zinc-500">
                        Tauri v2 desktop shell + .NET 10 local database engine
                      </div>
                    </div>
                    {updaterAvailable && (
                      <button
                        type="button"
                        disabled={checkingUpdate}
                        onClick={() => void handleCheckUpdates()}
                        className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
                        {checkingUpdate ? 'Checking…' : 'Check for Updates'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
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
                    placeholder={preset.defaultModel}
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
                              void fetchModels('custom', sc.url, apiKeyInput);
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
                    {hasApiKey && !destinationChanged ? (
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
                      hasApiKey && !destinationChanged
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
                {savedNotice && !error && (
                  <div className="rounded border border-emerald-800/60 bg-emerald-950/30 p-2 text-emerald-300">
                    {savedNotice}
                  </div>
                )}

                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={saving}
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
