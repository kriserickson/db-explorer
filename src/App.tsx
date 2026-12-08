import { useEffect } from 'react';
import { AiChatPanel } from './components/AiChatPanel';
import { ConnectionModal } from './components/ConnectionModal';
import { FileHistoryModal } from './components/FileHistoryModal';
import { ResultsGrid } from './components/ResultsGrid';
import { Sidebar } from './components/Sidebar';
import { SqlEditorPane } from './components/SqlEditorPane';
import { useWorkspaceStore } from './store/useWorkspaceStore';

export function App() {
  const { bootstrap, statusMessage } = useWorkspaceStore();

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  return (
    <div className="flex h-screen w-screen flex-col bg-zinc-950 text-zinc-100">
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="flex min-w-0 flex-1 flex-col">
          <SqlEditorPane />
          <ResultsGrid />
        </main>
        <AiChatPanel />
      </div>

      <footer className="flex h-6 shrink-0 items-center justify-between border-t border-zinc-800 bg-zinc-900 px-3 text-[11px] text-zinc-400">
        <span>DB Explorer · Tauri + .NET 10 Sidecar + React</span>
        <span className="truncate">{statusMessage}</span>
      </footer>

      <FileHistoryModal />
      <ConnectionModal />
    </div>
  );
}
