import { useState } from 'react';
import { ArrowLeftToLine, Send, Shield, Sparkles } from 'lucide-react';
import { api } from '../api/client';
import type { AiChatMessage, AiExposureMode } from '../api/types';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

interface ChatTurn extends AiChatMessage {
  suggestedSql?: string | null;
  contextUsed?: string[];
}

interface AiChatPanelProps {
  width: number;
}

export function AiChatPanel({ width }: AiChatPanelProps) {
  const {
    activeProjectId,
    tabs,
    activeTabId,
    showAiPanel,
    aiExposureMode,
    setAiExposureMode,
    setActiveTabContent,
    openScratchTab,
    setStatusMessage,
  } = useWorkspaceStore();

  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;

  const [messages, setMessages] = useState<ChatTurn[]>([
    {
      role: 'assistant',
      content:
        'Ask me to write, optimize, or debug SQL for your active connection. Use the Exposure toggle above to control what database metadata is shared.',
    },
  ]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);

  if (!showAiPanel) return null;

  const handleSend = async () => {
    const prompt = input.trim();
    if (!prompt || !activeProjectId || busy) return;

    const nextHistory: ChatTurn[] = [...messages, { role: 'user', content: prompt }];
    setMessages(nextHistory);
    setInput('');
    setBusy(true);

    try {
      const res = await api.aiChat({
        projectId: activeProjectId,
        connectionId: activeTab?.connectionId ?? null,
        activeSql: activeTab?.content ?? '',
        lastError: activeTab?.queryResult?.error ?? null,
        exposureMode: aiExposureMode,
        messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
      });

      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          content: res.reply,
          suggestedSql: res.suggestedSql,
          contextUsed: res.contextUsed,
        },
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', content: `Error: ${err instanceof Error ? err.message : String(err)}` },
      ]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside style={{ width }} className="flex h-full shrink-0 flex-col bg-zinc-900/90 text-xs">
      <div className="border-b border-zinc-800 p-3">
        <div className="mb-2 flex items-center gap-1.5 font-semibold text-zinc-100">
          <Sparkles className="h-4 w-4 text-sky-400" />
          DB-Aware AI Assistant
        </div>
        <label className="mb-1 flex items-center gap-1 text-[10px] tracking-wider text-zinc-400 uppercase">
          <Shield className="h-3 w-3 text-emerald-400" />
          Context Exposure Tier
        </label>
        <select
          className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200 outline-none focus:border-sky-500"
          value={aiExposureMode}
          onChange={(e) => setAiExposureMode(e.target.value as AiExposureMode)}
        >
          <option value="SchemaOnly">1. Schema Only (Zero Row Data)</option>
          <option value="SchemaAndDiagnostics">2. Schema + SQL Errors / Plans</option>
          <option value="ReadOnlySampling">3. Read-Only Sampling (Opt-in)</option>
        </select>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {messages.map((m, idx) => (
          <div
            key={idx}
            className={`rounded-md p-2.5 ${
              m.role === 'user' ? 'ml-6 bg-sky-600/20 text-sky-100' : 'mr-2 border border-zinc-800 bg-zinc-950/70 text-zinc-200'
            }`}
          >
            <div className="whitespace-pre-wrap leading-relaxed">{m.content}</div>
            {m.contextUsed && m.contextUsed.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1">
                {m.contextUsed.map((ctx) => (
                  <span key={ctx} className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                    {ctx}
                  </span>
                ))}
              </div>
            )}
            {m.suggestedSql && (
              <button
                onClick={() => {
                  if (activeTab) {
                    setActiveTabContent(m.suggestedSql!);
                  } else {
                    openScratchTab({ title: 'AI Query', content: m.suggestedSql! });
                  }
                  setStatusMessage('Inserted AI SQL into editor');
                }}
                className="mt-2 flex items-center gap-1 rounded bg-sky-600/80 px-2 py-1 text-[11px] font-medium text-white hover:bg-sky-500"
              >
                <ArrowLeftToLine className="h-3 w-3" />
                Insert SQL into Editor
              </button>
            )}
          </div>
        ))}
        {busy && <div className="text-zinc-500">Thinking with schema context…</div>}
      </div>

      <div className="border-t border-zinc-800 p-2.5">
        <div className="flex gap-1.5">
          <input
            className="flex-1 rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-sky-500"
            placeholder="Ask about tables, joins, filters…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void handleSend()}
          />
          <button
            onClick={() => void handleSend()}
            disabled={busy || !input.trim()}
            className="rounded bg-sky-600 px-2.5 py-1.5 text-white hover:bg-sky-500 disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </aside>
  );
}
