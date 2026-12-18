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
import { SqlEditorPane, type EditorEditAction, type SqlEditorPaneHandle } from './components/SqlEditorPane';
import { SshProfileModal } from './components/SshProfileModal';
import { TopBar } from './components/TopBar';
import { useDialogStore } from './store/useDialogStore';
import { flushAllBackups, useWorkspaceStore } from './store/useWorkspaceStore';
import { useAzureFirewallProgress } from './utils/azureFirewall';
import { useColorMode } from './utils/appearance';
import {
  formatKeybinding,
  isRecordingKeybinding,
  resolveGlobalShortcutAction,
} from './utils/keybindings';
import { isTauriRuntime } from './utils/nativeDialogs';
import { GITHUB_RELEASES_URL, openExternalUrl } from './utils/updater';

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

const EDIT_ACTION_MAP: Record<string, EditorEditAction> = {
  'edit-undo': 'undo',
  'edit-redo': 'redo',
  'edit-cut': 'cut',
  'edit-copy': 'copy',
  'edit-paste': 'paste',
  'edit-select-all': 'selectAll',
};

async function closeApp(command: 'exit_app' | 'confirm_app_close') {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([flushAllBackups(), new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 2500);
    })]);
  } finally {
    clearTimeout(timer);
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke(command);
  }
}

export function App() {
  const {
    projects,
    activeProjectId,
    bootstrap,
    sidebarWidth, setSidebarWidth,
    aiWidth, setAiWidth,
    editorHeight, setEditorHeight,
    showLeftSidebar,
    showBottomPanel,
    showAiPanel,
    statusMessage,
    openHelpModal,
    keybindings,
  } = useWorkspaceStore();

  const hasActiveProject = Boolean(activeProjectId && projects.some((p) => p.id === activeProjectId));

  const theme = useWorkspaceStore((s) => s.colorTheme);
  const colorMode = useColorMode();
  const addingAzureRule = useAzureFirewallProgress((state) => state.pending > 0);
  useEffect(() => {
    document.documentElement.dataset.mode = colorMode;
    document.documentElement.dataset.theme = theme;
  }, [colorMode, theme]);

  const [appVersion, setAppVersion] = useState(sourceVersion);
  const [devtoolsAvailable, setDevtoolsAvailable] = useState(false);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    void import('@tauri-apps/api/app')
      .then(({ getVersion }) => getVersion())
      .then((version) => { if (!cancelled) setAppVersion(version); })
      .catch(() => { /* Keep the source version if native metadata is unavailable. */ });
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<boolean>('is_devtools_available'))
      .then((avail) => { if (!cancelled) setDevtoolsAvailable(Boolean(avail)); })
      .catch(() => { /* Ignore if unavailable. */ });
    return () => { cancelled = true; };
  }, []);

  const lastActionRef = useRef<{ id: string; at: number } | null>(null);
  const sqlEditorRef = useRef<SqlEditorPaneHandle>(null);

  const triggerEditCommand = useCallback((action: EditorEditAction) => {
    if (sqlEditorRef.current?.triggerEditAction(action)) {
      return;
    }
    if (action === 'selectAll') {
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        active.select();
        return;
      }
      document.execCommand('selectAll');
      return;
    }
    if (action === 'paste') {
      const active = document.activeElement;
      if (
        (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) &&
        typeof navigator !== 'undefined' &&
        navigator.clipboard?.readText
      ) {
        void navigator.clipboard.readText().then((text) => {
          const start = active.selectionStart ?? active.value.length;
          const end = active.selectionEnd ?? active.value.length;
          active.setRangeText(text, start, end, 'end');
          active.dispatchEvent(new Event('input', { bubbles: true }));
        }).catch(() => {
          document.execCommand('paste');
        });
        return;
      }
      document.execCommand('paste');
      return;
    }
    document.execCommand(action);
  }, []);

  const dispatchMenuAction = useCallback(
    (actionId: string) => {
      const now = Date.now();
      if (lastActionRef.current && lastActionRef.current.id === actionId && now - lastActionRef.current.at < 120) {
        return;
      }
      lastActionRef.current = { id: actionId, at: now };

      const editAction = EDIT_ACTION_MAP[actionId];
      if (editAction) {
        triggerEditCommand(editAction);
        return;
      }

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
        case 'view-toggle-toolbar':
          st.setShowEditorToolbar(!st.showEditorToolbar);
          break;
        case 'view-reset-layout':
          st.resetLayout();
          break;
        case 'view-fullscreen':
          if (isTauriRuntime()) {
            void import('@tauri-apps/api/core')
              .then(({ invoke }) => invoke('toggle_fullscreen'))
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                st.setStatusMessage(`Could not toggle full screen: ${msg}`);
              });
          } else if (document.fullscreenElement) {
            void document.exitFullscreen().catch(() => {});
          } else {
            void document.documentElement.requestFullscreen?.().catch(() => {});
          }
          break;
        case 'view-devtools':
          if (isTauriRuntime()) {
            void import('@tauri-apps/api/core')
              .then(({ invoke }) => invoke('open_devtools'))
              .catch(() => {});
          }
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
          st.openHelpModal('help');
          break;
        case 'help-check-updates':
          st.openHelpModal('updates');
          break;
        case 'help-releases':
          void openExternalUrl(GITHUB_RELEASES_URL).catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            st.setStatusMessage(`Could not open releases page: ${msg}`);
          });
          break;
        case 'open-log-folder':
          if (isTauriRuntime()) {
            void import('@tauri-apps/api/core')
              .then(({ invoke }) => invoke('open_log_folder_command'))
              .catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                st.setStatusMessage(`Could not open log folder: ${msg}`);
              });
          }
          break;
        case 'app-exit':
          if (isTauriRuntime()) {
            void closeApp('exit_app').catch((error) => st.setStatusMessage(String(error)));
          }
          break;
      }
    },
    [triggerEditCommand]
  );

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    const flush = () => void flushAllBackups();
    const onVisibility = () => { if (document.hidden) flush(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    let disposed = false;
    const listener = isTauriRuntime() && import('@tauri-apps/api/event').then(({ listen }) =>
      listen('app-close-requested', () => {
        if (!disposed) void closeApp('confirm_app_close').catch((error) =>
          useWorkspaceStore.getState().setStatusMessage(String(error)));
      }));
    return () => {
      disposed = true;
      if (listener) void listener.then((unlisten) => unlisten());
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
    };
  }, []);

  // Keep native macOS menu items (New Connection, New/Open SQL File) enabled only when a project is active
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('set_project_menu_items_enabled', { enabled: hasActiveProject }))
      .catch(() => {
        // Ignore if command is unavailable
      });
  }, [hasActiveProject]);

  // Listen for native Tauri menu events (macOS system menu bar)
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

  // Unified customizable keyboard shortcut handler (capture phase so custom bindings also work inside Monaco)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isRecordingKeybinding()) return;
      const hasDialog = Boolean(useDialogStore.getState().active);

      if (
        !hasDialog &&
        devtoolsAvailable &&
        e.key === 'F12' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        e.preventDefault();
        e.stopPropagation();
        dispatchMenuAction('view-devtools');
        return;
      }

      const st = useWorkspaceStore.getState();
      const actionId = resolveGlobalShortcutAction(e, st.keybindings, {
        hasActiveDialog: hasDialog,
        hasActiveTab: Boolean(st.activeTabId),
      });
      if (!actionId) return;

      e.preventDefault();
      e.stopPropagation();
      dispatchMenuAction(actionId);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [devtoolsAvailable, dispatchMenuAction]);

  const footerHints = [
    `DB Explorer v${appVersion}`,
    formatKeybinding(keybindings['view-command-palette'])
      ? `${formatKeybinding(keybindings['view-command-palette'])} Quick Open`
      : null,
    formatKeybinding(keybindings['open-settings'])
      ? `${formatKeybinding(keybindings['open-settings'])} Settings`
      : null,
    formatKeybinding(keybindings['help-open'])
      ? `${formatKeybinding(keybindings['help-open'])} Help`
      : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="flex h-screen w-screen flex-col bg-zinc-950 text-zinc-100">
      <TopBar
        onMenuAction={dispatchMenuAction}
        devtoolsAvailable={devtoolsAvailable}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showLeftSidebar && (
          <>
            <Sidebar width={sidebarWidth} />
            <SplitHandle
              direction="horizontal"
              onDrag={(d) => setSidebarWidth(clamp(useWorkspaceStore.getState().sidebarWidth + d, 210, 520))}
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
                onDrag={(d) => setEditorHeight(clamp(useWorkspaceStore.getState().editorHeight + d, 160, Math.max(220, window.innerHeight - 220)))}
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
              onDrag={(d) => setAiWidth(clamp(useWorkspaceStore.getState().aiWidth - d, 240, 540))}
              onReset={() => setAiWidth(330)}
            />
            <AiChatPanel width={aiWidth} />
          </>
        )}
      </div>

      <footer className="flex h-6 shrink-0 items-center justify-between border-t border-zinc-800 bg-zinc-900 px-3 text-[11px] text-zinc-400">
        <div className="flex items-center gap-3">
          <span>{footerHints}</span>
          <button
            onClick={() => openHelpModal('updates')}
            className="text-zinc-500 hover:text-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
            title="Check for DB Explorer updates"
          >
            Check Updates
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
