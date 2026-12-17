import { useCallback, useEffect, useRef, useState } from 'react';
import { version as sourceVersion } from '../package.json';
import { AiChatPanel } from './components/AiChatPanel';
import { AiDiffModal } from './components/AiDiffModal';
import { AppDialogHost } from './components/AppDialogHost';
import { CommandPalette } from './components/CommandPalette';
import { ConnectionModal } from './components/ConnectionModal';
import { FileHistoryModal } from './components/FileHistoryModal';
import { HelpModal } from './components/HelpModal';
import { ProjectModal } from './components/ProjectModal';
import { ResultsGrid } from './components/ResultsGrid';
import { SettingsModal } from './components/SettingsModal';
import { Sidebar } from './components/Sidebar';
import { SplitHandle } from './components/SplitPane';
import { SqlEditorPane, type SqlEditorPaneHandle } from './components/SqlEditorPane';
import { SshProfileModal } from './components/SshProfileModal';
import { TopBar } from './components/TopBar';
import { useWorkspaceStore } from './store/useWorkspaceStore';
import { useAzureFirewallProgress } from './utils/azureFirewall';
import { useColorMode } from './utils/appearance';
import { isTauriRuntime } from './utils/nativeDialogs';
import { checkForAppUpdate } from './utils/updater';

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

export function App() {
  const {
    projects,
    activeProjectId,
    bootstrap,
    showLeftSidebar,
    showBottomPanel,
    showAiPanel,
    statusMessage,
    setStatusMessage,
  } = useWorkspaceStore();

  const theme = useWorkspaceStore((s) => s.colorTheme);
  const colorMode = useColorMode();
  const addingAzureRule = useAzureFirewallProgress((state) => state.pending > 0);
  useEffect(() => {
    document.documentElement.dataset.mode = colorMode;
    document.documentElement.dataset.theme = theme;
  }, [colorMode, theme]);

  const hasActiveProject = Boolean(activeProjectId && projects.some((p) => p.id === activeProjectId));

  const [sidebarWidth, setSidebarWidth] = useState(290);
  const [aiWidth, setAiWidth] = useState(330);
  const [editorHeight, setEditorHeight] = useState(340);
  const [updatingApp, setUpdatingApp] = useState(false);
  const [appVersion, setAppVersion] = useState(sourceVersion);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    void import('@tauri-apps/api/app')
      .then(({ getVersion }) => getVersion())
      .then((version) => { if (!cancelled) setAppVersion(version); })
      .catch(() => { /* Keep the source version if native metadata is unavailable. */ });
    return () => { cancelled = true; };
  }, []);

  const lastActionRef = useRef<{ id: string; at: number } | null>(null);
  const sqlEditorRef = useRef<SqlEditorPaneHandle>(null);

  const resetPaneSizes = useCallback(() => {
    setSidebarWidth(290);
    setAiWidth(330);
    setEditorHeight(340);
  }, []);

  const dispatchMenuAction = useCallback(
    (actionId: string) => {
      const now = Date.now();
      if (lastActionRef.current && lastActionRef.current.id === actionId && now - lastActionRef.current.at < 120) {
        return;
      }
      lastActionRef.current = { id: actionId, at: now };

      const st = useWorkspaceStore.getState();
      switch (actionId) {
        case 'open-settings':
          st.openSettingsModal('general');
          break;
        case 'file-new':
          void st.promptNewSqlFile();
          break;
        case 'file-new-scratch':
          st.openScratchTab();
          break;
        case 'file-open':
          void st.openSqlFileFromDisk();
          break;
        case 'file-save':
          void st.saveActiveTab('save');
          break;
        case 'file-close-tab':
          if (st.activeTabId) void st.closeTab(st.activeTabId);
          break;
        case 'project-manage':
          st.setShowProjectModal(true);
          break;
        case 'connection-new':
          st.openConnectionModal(null);
          break;
        case 'view-command-palette':
          st.setShowCommandPalette(!st.showCommandPalette);
          break;
        case 'view-toggle-sidebar':
          st.setShowLeftSidebar(!st.showLeftSidebar);
          break;
        case 'view-toggle-results':
          st.setShowBottomPanel(!st.showBottomPanel);
          break;
        case 'view-toggle-ai':
          st.setShowAiPanel(!st.showAiPanel);
          break;
        case 'view-reset-layout':
          st.resetLayout();
          resetPaneSizes();
          break;
        case 'query-run':
          sqlEditorRef.current?.runQuery();
          break;
        case 'query-cancel':
          void st.cancelActiveQuery();
          break;
        case 'query-format':
          st.formatActiveSql();
          break;
        case 'help-open':
          st.openHelpModal(false);
          break;
        case 'help-check-updates':
          st.openHelpModal(true);
          break;
      }
    },
    [resetPaneSizes]
  );

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Keep native Tauri menu items (New Connection, New/Open SQL File) enabled only when a project is active
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('set_project_menu_items_enabled', { enabled: hasActiveProject }))
      .catch(() => {
        // Ignore if command is unavailable
      });
  }, [hasActiveProject]);

  // Listen for native Tauri menu events (macOS & Windows)
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;

    void import('@tauri-apps/api/event').then(({ listen }) => {
      void listen<string>('menu-action', (event) => {
        if (!disposed && typeof event.payload === 'string') {
          dispatchMenuAction(event.payload);
        }
      }).then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      });
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [dispatchMenuAction]);

  const handleCheckUpdates = async () => {
    if (updatingApp) return;
    setUpdatingApp(true);
    try {
      await checkForAppUpdate(setStatusMessage, appVersion);
    } finally {
      setUpdatingApp(false);
    }
  };

  // Global IDE keyboard shortcuts (works in both browser dev mode and Tauri desktop)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F1' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        dispatchMenuAction('help-open');
        return;
      }

      if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        dispatchMenuAction('query-format');
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const key = e.key.toLowerCase();

      if (key === 'k') {
        e.preventDefault();
        dispatchMenuAction('view-command-palette');
      } else if (key === ',') {
        e.preventDefault();
        dispatchMenuAction('open-settings');
      } else if (key === 'n' && e.shiftKey) {
        e.preventDefault();
        dispatchMenuAction('file-new-scratch');
      } else if (key === 'n') {
        e.preventDefault();
        dispatchMenuAction('file-new');
      } else if (key === 'o') {
        e.preventDefault();
        dispatchMenuAction('file-open');
      } else if (key === 'w') {
        const st = useWorkspaceStore.getState();
        if (st.activeTabId) {
          e.preventDefault();
          dispatchMenuAction('file-close-tab');
        }
      } else if (key === 'b' && !e.shiftKey) {
        e.preventDefault();
        dispatchMenuAction('view-toggle-sidebar');
      } else if (key === 'j' && !e.shiftKey) {
        e.preventDefault();
        dispatchMenuAction('view-toggle-results');
      } else if (key === 'i' && e.shiftKey) {
        e.preventDefault();
        dispatchMenuAction('view-toggle-ai');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dispatchMenuAction]);

  return (
    <div className="flex h-screen w-screen flex-col bg-zinc-950 text-zinc-100">
      <TopBar onResetSizes={resetPaneSizes} />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showLeftSidebar && (
          <>
            <Sidebar width={sidebarWidth} />
            <SplitHandle
              direction="horizontal"
              onDrag={(d) => setSidebarWidth((w) => clamp(w + d, 210, 520))}
              onReset={() => setSidebarWidth(290)}
            />
          </>
        )}

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <SqlEditorPane ref={sqlEditorRef} height={editorHeight} fillHeight={!showBottomPanel} />
          {showBottomPanel && (
            <>
              <SplitHandle
                direction="vertical"
                onDrag={(d) => setEditorHeight((h) => clamp(h + d, 160, Math.max(220, window.innerHeight - 220)))}
                onReset={() => setEditorHeight(340)}
              />
              <ResultsGrid />
            </>
          )}
        </main>

        {showAiPanel && (
          <>
            <SplitHandle
              direction="horizontal"
              onDrag={(d) => setAiWidth((w) => clamp(w - d, 240, 540))}
              onReset={() => setAiWidth(330)}
            />
            <AiChatPanel width={aiWidth} />
          </>
        )}
      </div>

      <footer className="flex h-6 shrink-0 items-center justify-between border-t border-zinc-800 bg-zinc-900 px-3 text-[11px] text-zinc-400">
        <div className="flex items-center gap-3">
          <span>DB Explorer v{appVersion} · Ctrl+K Quick Open · Ctrl+, Settings · F1 Help</span>
          <button
            onClick={() => void handleCheckUpdates()}
            disabled={updatingApp}
            className="text-zinc-500 hover:text-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
            title="Check for DB Explorer updates"
          >
            {updatingApp ? 'Checking…' : 'Check Updates'}
          </button>
        </div>
        <span className="truncate">{statusMessage}</span>
      </footer>

      <FileHistoryModal />
      <ConnectionModal />
      <ProjectModal />
      <SshProfileModal />
      <CommandPalette />
      <SettingsModal appVersion={appVersion} />
      <HelpModal appVersion={appVersion} />
      <AiDiffModal />
      <AppDialogHost />
      {addingAzureRule && (
        <div role="status" className="fixed bottom-8 left-3 z-[110] rounded-md border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 shadow-xl">
          Adding Azure firewall rule…
        </div>
      )}
    </div>
  );
}
