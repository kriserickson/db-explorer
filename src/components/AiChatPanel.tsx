import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeftToLine,
  Check,
  Copy,
  GitCompare,
  Play,
  Send,
  Settings,
  Shield,
  Sparkles,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  AiApprovalResultResponse,
  AiChatMessage,
  AiExposureMode,
  AiSamplingApprovalRequest,
  AiToolTrace,
} from '../api/types';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { FlatSelect } from './FlatSelect';

export interface ChatTurn extends AiChatMessage {
  id: string;
  tier: AiExposureMode; // Minimum exposure tier required to resend this turn outbound
  suggestedSql?: string | null;
  contextUsed?: string[];
  toolTraces?: AiToolTrace[];
  pendingApprovals?: AiSamplingApprovalRequest[];
  approvalResults?: Record<string, AiApprovalResultResponse>;
  streaming?: boolean;
}

const TIER_RANK: Record<AiExposureMode, number> = {
  SchemaOnly: 0,
  SchemaAndDiagnostics: 1,
  ReadOnlySampling: 2,
};

export function filterOutboundTurns(
  turns: ChatTurn[],
  activeExposure: AiExposureMode
): AiChatMessage[] {
  const maxRank = TIER_RANK[activeExposure];
  return turns
    .filter((t) => t.id !== 'welcome' && TIER_RANK[t.tier] <= maxRank)
    .map((t) => ({ role: t.role, content: t.content }));
}

const WELCOME_TURN: ChatTurn = {
  id: 'welcome',
  role: 'assistant',
  tier: 'SchemaOnly',
  content:
    'Ask me to write, optimize, or debug SQL for your active connection. Chat history is isolated per project and AI endpoint, and higher-tier diagnostic or sample turns are automatically excluded if you lower the Exposure Tier.',
};

interface AiChatPanelProps {
  width: number;
}

function renderMarkdownBlocks(text: string, onCopySql: (sql: string) => void) {
  const parts: { kind: 'text' | 'code'; lang?: string; content: string }[] = [];
  const fenceRe = /```(\w*)\n([\s\S]*?)```/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;

  while ((m = fenceRe.exec(text)) !== null) {
    if (m.index > lastIdx) {
      parts.push({ kind: 'text', content: text.slice(lastIdx, m.index) });
    }
    parts.push({ kind: 'code', lang: m[1] || 'sql', content: m[2].trimEnd() });
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < text.length) {
    parts.push({ kind: 'text', content: text.slice(lastIdx) });
  }

  return parts.map((part, idx) => {
    if (part.kind === 'code') {
      return (
        <div key={idx} className="my-2 overflow-hidden rounded border border-zinc-800 bg-zinc-950">
          <div className="flex items-center justify-between border-b border-zinc-800/80 bg-zinc-900/70 px-2 py-1 text-[10px] text-zinc-400">
            <span className="uppercase">{part.lang}</span>
            <button
              onClick={() => onCopySql(part.content)}
              className="flex items-center gap-1 text-zinc-400 hover:text-zinc-100"
            >
              <Copy className="h-2.5 w-2.5" />
              Copy
            </button>
          </div>
          <pre className="overflow-x-auto p-2 font-mono text-[11px] text-sky-200">{part.content}</pre>
        </div>
      );
    }

    return (
      <div key={idx} className="whitespace-pre-wrap leading-relaxed">
        {part.content.split(/(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`]+`)/g).map((seg, sIdx) => {
          if (seg.startsWith('**') && seg.endsWith('**')) {
            return (
              <strong key={sIdx} className="font-semibold text-zinc-100">
                {seg.slice(2, -2)}
              </strong>
            );
          }
          if (seg.startsWith('*') && seg.endsWith('*') && seg.length > 2) {
            return (
              <em key={sIdx} className="italic text-zinc-400">
                {seg.slice(1, -1)}
              </em>
            );
          }
          if (seg.startsWith('`') && seg.endsWith('`')) {
            return (
              <code key={sIdx} className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-[11px] text-amber-200">
                {seg.slice(1, -1)}
              </code>
            );
          }
          return <span key={sIdx}>{seg}</span>;
        })}
      </div>
    );
  });
}

export function AiChatPanel({ width }: AiChatPanelProps) {
  const {
    activeProjectId,
    tabs,
    activeTabId,
    showAiPanel,
    aiExposureMode,
    aiEndpointScopeKey,
    pendingAiFixPrompt,
    setAiExposureMode,
    openSettingsModal,
    openAiDiffModal,
    applyAiSqlToTab,
    openScratchTab,
    consumePendingAiFixPrompt,
    setStatusMessage,
  } = useWorkspaceStore();

  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;

  // Partition conversations by (projectId, AI endpoint scope) so switching projects or providers never leaks history
  const threadScopeKey = `${activeProjectId ?? 'none'}::${aiEndpointScopeKey}`;
  const [threadsByScope, setThreadsByScope] = useState<Record<string, ChatTurn[]>>({});
  const messages = threadsByScope[threadScopeKey] ?? [WELCOME_TURN];

  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scrollEndRef = useRef<HTMLDivElement>(null);

  const updateScopedMessages = (scopeKey: string, updater: (prev: ChatTurn[]) => ChatTurn[]) => {
    setThreadsByScope((all) => {
      const current = all[scopeKey] ?? [WELCOME_TURN];
      return { ...all, [scopeKey]: updater(current) };
    });
  };

  // Abort any in-flight stream if the user switches project or AI endpoint
  useEffect(() => {
    abortRef.current?.abort();
  }, [threadScopeKey]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, busy]);

  const sendPrompt = async (
    promptText: string,
    opts?: {
      turnTier?: AiExposureMode;
      contextOverride?: {
        projectId: string;
        connectionId: string | null;
        database: string | null;
        activeSql: string;
        lastError: string | null;
      };
    }
  ) => {
    const prompt = promptText.trim();
    const targetProjectId = opts?.contextOverride?.projectId ?? activeProjectId;
    if (!prompt || !targetProjectId || busy) return;

    const currentExposure = useWorkspaceStore.getState().aiExposureMode;
    const turnTier: AiExposureMode = opts?.turnTier ?? 'SchemaOnly';
    const scopeKey = `${targetProjectId}::${useWorkspaceStore.getState().aiEndpointScopeKey}`;

    const userTurn: ChatTurn = {
      id: `u_${Date.now()}`,
      role: 'user',
      tier: turnTier,
      content: prompt,
    };
    const assistantId = `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const assistantStub: ChatTurn = {
      id: assistantId,
      role: 'assistant',
      tier: turnTier,
      content: '',
      contextUsed: [],
      toolTraces: [],
      pendingApprovals: [],
      approvalResults: {},
      streaming: true,
    };

    const existingTurns = threadsByScope[scopeKey] ?? [WELCOME_TURN];
    const historyForApi = filterOutboundTurns([...existingTurns, userTurn], currentExposure);

    updateScopedMessages(scopeKey, (prev) => [...prev, userTurn, assistantStub]);
    setBusy(true);

    const controller = new AbortController();
    abortRef.current = controller;

    const updateAssistant = (updater: (t: ChatTurn) => ChatTurn) => {
      updateScopedMessages(scopeKey, (prev) => prev.map((m) => (m.id === assistantId ? updater(m) : m)));
    };

    try {
      await api.streamAiChat(
        {
          projectId: targetProjectId,
          connectionId: opts?.contextOverride ? opts.contextOverride.connectionId : (activeTab?.connectionId ?? null),
          database: opts?.contextOverride ? opts.contextOverride.database : (activeTab?.database ?? null),
          activeSql: opts?.contextOverride ? opts.contextOverride.activeSql : (activeTab?.content ?? ''),
          lastError: opts?.contextOverride ? opts.contextOverride.lastError : (activeTab?.queryResult?.error ?? null),
          exposureMode: currentExposure,
          messages: historyForApi,
        },
        {
          onContext: (ctx) => updateAssistant((t) => ({ ...t, contextUsed: ctx })),
          onTool: (trace) =>
            updateAssistant((t) => ({ ...t, toolTraces: [...(t.toolTraces ?? []), trace] })),
          onDelta: (delta) => updateAssistant((t) => ({ ...t, content: t.content + delta })),
          onApprovalRequired: (appr) =>
            updateAssistant((t) => {
              const cur = t.pendingApprovals ?? [];
              if (cur.some((a) => a.approvalId === appr.approvalId)) return t;
              return { ...t, pendingApprovals: [...cur, appr] };
            }),
          onDone: (res) =>
            updateAssistant((t) => {
              const mergedApprovals = [...(t.pendingApprovals ?? [])];
              for (const appr of res.pendingApprovals ?? (res.pendingApproval ? [res.pendingApproval] : [])) {
                if (!mergedApprovals.some((a) => a.approvalId === appr.approvalId)) {
                  mergedApprovals.push(appr);
                }
              }
              return {
                ...t,
                content: res.reply || t.content,
                suggestedSql: res.suggestedSql,
                contextUsed: res.contextUsed?.length ? res.contextUsed : t.contextUsed,
                pendingApprovals: mergedApprovals,
                streaming: false,
              };
            }),
          onError: (msg) =>
            updateAssistant((t) => ({
              ...t,
              content: t.content ? `${t.content}\n\nError: ${msg}` : `Error: ${msg}`,
              streaming: false,
            })),
        },
        controller.signal
      );
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        updateAssistant((t) => ({ ...t, streaming: false }));
      } else {
        updateAssistant((t) => ({
          ...t,
          content: `Error: ${err instanceof Error ? err.message : String(err)}`,
          streaming: false,
        }));
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
    }
  };

  // Handle "Fix with AI" using the frozen failed-query context snapshot (never current editor state!)
  useEffect(() => {
    if (!pendingAiFixPrompt || busy) return;
    const snap = pendingAiFixPrompt;
    consumePendingAiFixPrompt();
    void sendPrompt(snap.prompt, {
      turnTier: 'SchemaAndDiagnostics',
      contextOverride: {
        projectId: snap.projectId,
        connectionId: snap.connectionId,
        database: snap.database,
        activeSql: snap.sql,
        lastError: snap.errorMessage,
      },
    });
  }, [pendingAiFixPrompt, busy]);

  if (!showAiPanel) return null;

  const handleResolveApproval = async (turnId: string, approval: AiSamplingApprovalRequest, approved: boolean) => {
    const scopeAtClick = threadScopeKey;
    setResolvingApprovalId(approval.approvalId);
    try {
      const result = await api.resolveAiApproval(approval.approvalId, approved);
      updateScopedMessages(scopeAtClick, (prev) =>
        prev.map((m) =>
          m.id === turnId
            ? {
                ...m,
                approvalResults: { ...(m.approvalResults ?? {}), [approval.approvalId]: result },
              }
            : m
        )
      );

      if (approved && !result.error && result.columns && result.rows) {
        setStatusMessage(`Sampled ${result.rows.length} read-only row(s)`);
      } else if (!approved) {
        setStatusMessage('Denied read-only sampling request');
      } else if (result.error) {
        setStatusMessage(`Sample query failed: ${result.error}`);
      }
    } catch (err) {
      setStatusMessage(`Approval error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setResolvingApprovalId(null);
    }
  };

  const handleSendSampleBackToAi = (approval: AiSamplingApprovalRequest, result: AiApprovalResultResponse) => {
    if (aiExposureMode !== 'ReadOnlySampling') {
      setStatusMessage('Switch Exposure Tier to Read-Only Sampling to send sample rows to AI.');
      return;
    }
    const header = (result.columns ?? []).join(' | ');
    const rowsText = (result.rows ?? [])
      .map((r) => r.map((v) => (v === null || v === undefined ? 'NULL' : String(v))).join(' | '))
      .join('\n');
    void sendPrompt(
      `Here is the approved 5-row read-only sample result for \`${approval.sql}\`:\n\n${header}\n${rowsText}\n\nPlease refine your SQL recommendation using this sample.`,
      { turnTier: 'ReadOnlySampling' }
    );
  };

  return (
    <aside style={{ width }} className="flex h-full shrink-0 flex-col bg-zinc-900/90 text-xs">
      <div className="border-b border-zinc-800 p-3">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-1.5 font-semibold text-zinc-100">
            <Sparkles className="h-4 w-4 text-sky-400" />
            DB-Aware AI Assistant
          </div>
          <button
            onClick={() => openSettingsModal('ai')}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            title="Open AI Assistant settings (Ctrl+,)"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        </div>

        <label className="mb-1 flex items-center gap-1 text-[10px] tracking-wider text-zinc-400 uppercase">
          <Shield className="h-3 w-3 text-emerald-400" />
          Context Exposure Tier
        </label>
        <FlatSelect
          size="sm"
          buttonClassName="bg-zinc-950"
          value={aiExposureMode}
          onChange={(v) => setAiExposureMode(v as AiExposureMode)}
          ariaLabel="Context Exposure Tier"
          options={[
            { value: 'SchemaOnly', label: '1. Schema Only (Zero Row Data)' },
            { value: 'SchemaAndDiagnostics', label: '2. Schema + SQL Errors / Plans' },
            { value: 'ReadOnlySampling', label: '3. Read-Only Sampling (Approval Required)' },
          ]}
        />
      </div>

      {/* Chat Messages */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {messages.map((m) => {
          const excludedByTier = m.id !== 'welcome' && TIER_RANK[m.tier] > TIER_RANK[aiExposureMode];

          return (
            <div
              key={m.id}
              className={`rounded-md p-2.5 ${
                m.role === 'user'
                  ? 'ml-6 bg-sky-600/20 text-sky-100'
                  : 'mr-1 border border-zinc-800 bg-zinc-950/70 text-zinc-200'
              } ${excludedByTier ? 'opacity-65' : ''}`}
            >
              {excludedByTier && (
                <div className="mb-1.5 inline-block rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-amber-300">
                  Excluded from outbound history under {aiExposureMode}
                </div>
              )}

              {m.toolTraces && m.toolTraces.length > 0 && (
                <div className="mb-2 space-y-1">
                  {m.toolTraces.map((tr, i) => (
                    <div
                      key={i}
                      className="flex items-center gap-1.5 rounded bg-zinc-900 px-2 py-1 text-[10px] text-zinc-400"
                    >
                      <Wrench className="h-2.5 w-2.5 shrink-0 text-sky-400" />
                      <span className="font-mono text-sky-300">{tr.toolName}</span>
                      <span className="truncate text-zinc-500">({tr.argumentsSummary})</span>
                      <span className="ml-auto shrink-0 text-emerald-400">{tr.resultSummary}</span>
                    </div>
                  ))}
                </div>
              )}

              {renderMarkdownBlocks(m.content, (sql) => {
                void navigator.clipboard.writeText(sql);
                setStatusMessage('Copied SQL to clipboard');
              })}
              {m.streaming && <span className="ml-1 inline-block h-3 w-1.5 animate-pulse bg-sky-400 align-middle" />}

              {/* Render EVERY pending approval issued in this turn */}
              {m.pendingApprovals &&
                m.pendingApprovals.map((appr) => {
                  const res = m.approvalResults?.[appr.approvalId];
                  return (
                    <div
                      key={appr.approvalId}
                      className="mt-2.5 rounded border border-amber-700/60 bg-amber-950/25 p-2.5 text-[11px]"
                    >
                      <div className="mb-1 flex flex-wrap items-center justify-between gap-1 font-medium text-amber-300">
                        <span>Read-Only Sample Approval (max 5 rows)</span>
                      </div>
                      <div className="mb-1 text-[10px] text-zinc-400">
                        Target: <span className="text-zinc-200">{appr.targetSummary}</span>
                      </div>
                      <div className="mb-1.5 text-zinc-300">{appr.reason}</div>
                      <pre className="mb-2 overflow-x-auto rounded bg-zinc-950 p-2 font-mono text-[10px] text-amber-200">
                        {appr.sql}
                      </pre>

                      {!res ? (
                        <div className="flex gap-2">
                          <button
                            disabled={resolvingApprovalId === appr.approvalId}
                            onClick={() => void handleResolveApproval(m.id, appr, true)}
                            className="flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                          >
                            <Play className="h-3 w-3" />
                            Approve &amp; Sample
                          </button>
                          <button
                            disabled={resolvingApprovalId === appr.approvalId}
                            onClick={() => void handleResolveApproval(m.id, appr, false)}
                            className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-300 hover:bg-zinc-700"
                          >
                            <X className="h-3 w-3" />
                            Deny
                          </button>
                        </div>
                      ) : res.approved && !res.error ? (
                        <div className="space-y-1.5">
                          <div className="flex items-center gap-1 text-emerald-300">
                            <Check className="h-3 w-3" />
                            Approved — sampled {res.rows?.length ?? 0} row(s) in read-only tx
                          </div>
                          {res.columns && res.rows && (
                            <div className="max-h-32 overflow-auto rounded border border-zinc-800 bg-zinc-950 font-mono text-[10px]">
                              <table className="w-full border-collapse text-left">
                                <thead className="bg-zinc-900 text-zinc-400">
                                  <tr>
                                    {res.columns.map((c) => (
                                      <th key={c} className="border-b border-r border-zinc-800 px-1.5 py-1">
                                        {c}
                                      </th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  {res.rows.map((r, rIdx) => (
                                    <tr key={rIdx} className="border-b border-zinc-900">
                                      {r.map((cell, cIdx) => (
                                        <td
                                          key={cIdx}
                                          className="max-w-32 truncate border-r border-zinc-800/60 px-1.5 py-0.5 text-zinc-200"
                                        >
                                          {cell === null || cell === undefined ? 'NULL' : String(cell)}
                                        </td>
                                      ))}
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                          <button
                            onClick={() => handleSendSampleBackToAi(appr, res)}
                            disabled={aiExposureMode !== 'ReadOnlySampling'}
                            className="rounded bg-sky-600/80 px-2 py-1 text-[10px] font-medium text-white hover:bg-sky-500 disabled:opacity-40"
                            title={
                              aiExposureMode !== 'ReadOnlySampling'
                                ? 'Requires Read-Only Sampling exposure tier'
                                : undefined
                            }
                          >
                            Continue AI With Sample Data
                          </button>
                        </div>
                      ) : (
                        <div className="text-red-300/90">
                          {res.error ? `Error: ${res.error}` : 'Sampling denied by user.'}
                        </div>
                      )}
                    </div>
                  );
                })}

              {m.contextUsed && m.contextUsed.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {m.contextUsed.map((ctx) => (
                    <span key={ctx} className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                      {ctx}
                    </span>
                  ))}
                </div>
              )}

              {m.suggestedSql && !m.streaming && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <button
                    onClick={() => {
                      if (activeTab && activeProjectId) {
                        void applyAiSqlToTab(activeProjectId, activeTab.tabId, m.suggestedSql!);
                      } else {
                        openScratchTab({ title: 'AI Query', content: m.suggestedSql! });
                      }
                    }}
                    className="flex items-center gap-1 rounded bg-sky-600/80 px-2 py-1 text-[11px] font-medium text-white hover:bg-sky-500"
                  >
                    <ArrowLeftToLine className="h-3 w-3" />
                    Insert into Editor
                  </button>
                  <button
                    onClick={() => openAiDiffModal(m.suggestedSql!)}
                    className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700"
                  >
                    <GitCompare className="h-3 w-3 text-sky-400" />
                    Diff against Editor
                  </button>
                </div>
              )}
            </div>
          );
        })}
        <div ref={scrollEndRef} />
      </div>

      {/* Input (3+ line textarea; Enter sends, Shift+Enter inserts newline) */}
      <div className="border-t border-zinc-800 p-2.5">
        <div className="flex items-end gap-1.5">
          <textarea
            rows={3}
            className="min-h-[76px] max-h-48 flex-1 resize-y rounded border border-zinc-700 bg-zinc-950 px-2.5 py-2 text-xs leading-relaxed text-zinc-100 outline-none focus:border-sky-500"
            placeholder="Ask about tables, joins, errors… (Enter to send, Shift+Enter for new line)"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !busy && input.trim()) {
                e.preventDefault();
                const text = input;
                setInput('');
                void sendPrompt(text);
              }
            }}
          />
          {busy ? (
            <button
              onClick={() => abortRef.current?.abort()}
              className="flex h-9 shrink-0 items-center justify-center rounded bg-red-600 px-2.5 text-white hover:bg-red-500"
              title="Stop streaming"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
            </button>
          ) : (
            <button
              onClick={() => {
                const text = input;
                setInput('');
                void sendPrompt(text);
              }}
              disabled={!input.trim()}
              className="flex h-9 shrink-0 items-center justify-center rounded bg-sky-600 px-2.5 text-white hover:bg-sky-500 disabled:opacity-40"
              title="Send prompt (Enter)"
            >
              <Send className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
