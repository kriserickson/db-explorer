import { useEffect, useState } from 'react';
import { AlertTriangle, KeyRound, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react';
import { api } from '../api/client';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

const PRESETS: Record<string, { label: string; baseUrl: string; model: string; needsKey: boolean }> = {
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    needsKey: true,
  },
  anthropic: {
    label: 'Anthropic (Claude)',
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-sonnet-4-20250514',
    needsKey: true,
  },
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
    needsKey: true,
  },
  ollama: {
    label: 'Ollama (Local — Private)',
    baseUrl: 'http://localhost:11434/v1',
    model: 'llama3.1',
    needsKey: false,
  },
  custom: {
    label: 'Custom OpenAI-Compatible',
    baseUrl: 'http://localhost:1234/v1',
    model: 'local-model',
    needsKey: false,
  },
};

function normalizeOrigin(url: string): string | null {
  try {
    return new URL(url.trim()).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function AiSettingsModal() {
  const { showAiSettingsModal, setShowAiSettingsModal, setAiEndpointScopeKey, setStatusMessage } =
    useWorkspaceStore();

  const [provider, setProvider] = useState('openai');
  const [baseUrl, setBaseUrl] = useState(PRESETS.openai.baseUrl);
  const [model, setModel] = useState(PRESETS.openai.model);
  const [hasApiKey, setHasApiKey] = useState(false);
  const [boundProvider, setBoundProvider] = useState('openai');
  const [boundOrigin, setBoundOrigin] = useState<string | null>(normalizeOrigin(PRESETS.openai.baseUrl));
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!showAiSettingsModal) return;
    setError(null);
    setApiKeyInput('');
    void (async () => {
      try {
        const res = await api.getAiSettings();
        const p = res.provider || 'openai';
        const effectiveUrl = res.baseUrl ?? PRESETS[p]?.baseUrl ?? '';
        setProvider(p);
        setBaseUrl(effectiveUrl);
        setModel(res.model ?? PRESETS[p]?.model ?? '');
        setHasApiKey(res.hasApiKey);
        setBoundProvider(p);
        setBoundOrigin(res.boundOrigin ?? normalizeOrigin(effectiveUrl));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [showAiSettingsModal]);

  if (!showAiSettingsModal) return null;

  const handleProviderChange = (next: string) => {
    setProvider(next);
    const preset = PRESETS[next];
    if (preset) {
      setBaseUrl(preset.baseUrl);
      setModel(preset.model);
    }
  };

  const currentOrigin = normalizeOrigin(baseUrl);
  const destinationChanged =
    hasApiKey && (provider !== boundProvider || (boundOrigin !== null && currentOrigin !== boundOrigin));

  const handleSave = async (clearApiKey = false) => {
    setSaving(true);
    setError(null);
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
      setStatusMessage(
        clearApiKey
          ? 'Cleared saved AI API key from encrypted vault'
          : `Saved AI provider settings (${saved.provider} · ${saved.model ?? 'default'})`
      );
      if (!clearApiKey) {
        setShowAiSettingsModal(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const preset = PRESETS[provider] ?? PRESETS.custom;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      onClick={() => setShowAiSettingsModal(false)}
    >
      <div
        className="w-full max-w-md rounded-lg border border-zinc-700 bg-zinc-950 text-xs shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
            <Sparkles className="h-4 w-4 text-sky-400" />
            AI Provider Settings
          </div>
          <button
            onClick={() => setShowAiSettingsModal(false)}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          <div>
            <label className="mb-1 block text-zinc-400">Provider</label>
            <select
              className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
              value={provider}
              onChange={(e) => handleProviderChange(e.target.value)}
            >
              {Object.entries(PRESETS).map(([key, p]) => (
                <option key={key} value={key}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="mb-1 block text-zinc-400">Model</label>
            <input
              className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-mono text-zinc-100 outline-none focus:border-sky-500"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={preset.model}
            />
          </div>

          <div>
            <label className="mb-1 block text-zinc-400">Base URL</label>
            <input
              className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 font-mono text-zinc-100 outline-none focus:border-sky-500"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={preset.baseUrl}
            />
          </div>

          <div className="rounded border border-zinc-800 bg-zinc-900/50 p-3">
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
                  Destination changed from <code>{boundProvider}</code> (<code>{boundOrigin}</code>). Saving without a
                  new key clears the previous credential so it is never sent to a different endpoint.
                </span>
              </div>
            )}

            <input
              type="password"
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
              placeholder={
                hasApiKey && !destinationChanged ? 'Leave blank to keep existing key…' : 'Paste API key (optional for Ollama/Custom)…'
              }
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
            />

            {hasApiKey && !destinationChanged && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave(true)}
                className="mt-2 flex items-center gap-1 text-[11px] text-red-400 hover:text-red-300"
              >
                <Trash2 className="h-3 w-3" />
                Remove Saved Key
              </button>
            )}
          </div>

          {error && <div className="rounded border border-red-800/60 bg-red-950/30 p-2 text-red-300">{error}</div>}
        </div>

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-4 py-3">
          <button
            onClick={() => setShowAiSettingsModal(false)}
            className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            disabled={saving}
            onClick={() => void handleSave(false)}
            className="rounded bg-sky-600 px-3.5 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save Settings'}
          </button>
        </div>
      </div>
    </div>
  );
}
