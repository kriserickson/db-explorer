import { useEffect, useState } from 'react';
import { AiChatPanel } from './components/AiChatPanel';
import { AiDiffModal } from './components/AiDiffModal';
import { AiSettingsModal } from './components/AiSettingsModal';
import { AppDialogHost } from './components/AppDialogHost';
import { CommandPalette } from './components/CommandPalette';
import { ConnectionModal } from './components/ConnectionModal';
import { FileHistoryModal } from './components/FileHistoryModal';
import { ProjectModal } from './components/ProjectModal';
import { ResultsGrid } from './components/ResultsGrid';
import { Sidebar } from './components/Sidebar';
import { SplitHandle } from './components/SplitPane';
import { SqlEditorPane } from './components/SqlEditorPane';
import { SshProfileModal } from './components/SshProfileModal';
import { useWorkspaceStore } from './store/useWorkspaceStore';
import { checkForAppUpdate, isAppUpdaterAvailable } from './utils/updater';

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

export function App() {
  const { bootstrap, showAiPanel, statusMessage, setStatusMessage } = useWorkspaceStore();

  const [sidebarWidth, setSidebarWidth] = useState(290);
  const [aiWidth, setAiWidth] = useState(330);
  const [editorHeight, setEditorHeight] = useState(340);
  const [updaterAvailable, setUpdaterAvailable] = useState(false);
  const [updatingApp, setUpdatingApp] = useState(false);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    let active = true;
    void isAppUpdaterAvailable().then((available) => {
      if (active) setUpdaterAvailable(available);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleCheckUpdates = async () => {
    if (updatingApp) return;
    setUpdatingApp(true);
    try {
      await checkForAppUpdate(setStatusMessage);
    } finally {
      setUpdatingApp(false);
    }
  };

  // Global IDE keyboard shortcuts (Ctrl/Cmd+K quick switcher, Ctrl/Cmd+W close tab)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const st = useWorkspaceStore.getState();
        st.setShowCommandPalette(!st.showCommandPalette);
      } else if (mod && e.key.toLowerCase() === 'w') {
        const st = useWorkspaceStore.getState();
        if (st.activeTabId) {
          e.preventDefault();
          st.closeTab(st.activeTabId);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="flex h-screen w-screen flex-col bg-zinc-950 text-zinc-100">
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar width={sidebarWidth} />
        <SplitHandle
          direction="horizontal"
          onDrag={(d) => setSidebarWidth((w) => clamp(w + d, 210, 520))}
          onReset={() => setSidebarWidth(290)}
        />

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <SqlEditorPane height={editorHeight} />
          <SplitHandle
            direction="vertical"
            onDrag={(d) => setEditorHeight((h) => clamp(h + d, 160, Math.max(220, window.innerHeight - 200)))}
            onReset={() => setEditorHeight(340)}
          />
          <ResultsGrid />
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
          <span>DB Explorer · Tauri v2 + .NET 10 Sidecar · Ctrl+K Quick Open</span>
          {updaterAvailable && (
            <button
              onClick={() => void handleCheckUpdates()}
              disabled={updatingApp}
              className="text-zinc-500 hover:text-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
              title="Check for signed desktop app updates"
            >
              {updatingApp ? 'Updating…' : 'Check Updates'}
            </button>
          )}
        </div>
        <span className="truncate">{statusMessage}</span>
      </footer>

      <FileHistoryModal />
      <ConnectionModal />
      <ProjectModal />
      <SshProfileModal />
      <CommandPalette />
      <AiSettingsModal />
      <AiDiffModal />
      <AppDialogHost />
    </div>
  );
}
