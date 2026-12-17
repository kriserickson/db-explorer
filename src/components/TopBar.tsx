import { useEffect, useRef, useState } from 'react';
import {
  Database,
  ExternalLink,
  FileCode2,
  FolderOpen,
  FolderPlus,
  HelpCircle,
  Plus,
  RefreshCw,
  Save,
  Search,
  Settings,
  Terminal,
} from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { GITHUB_RELEASES_URL, openExternalUrl } from '../utils/updater';

function LayoutSplitIcon({ active }: { active: boolean }) {
  return (
    <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="2.5" y="3" width="5.5" height="14" rx="1.5" fill={active ? 'currentColor' : 'none'} fillOpacity={active ? 0.25 : 0} />
      <rect x="10.5" y="3" width="7" height="6" rx="1.5" />
      <rect x="10.5" y="11" width="7" height="6" rx="1.5" />
    </svg>
  );
}

function PanelLeftIcon({ active }: { active: boolean }) {
  return (
    <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="2.5" y="3.5" width="15" height="13" rx="2.5" />
      {active ? (
        <path d="M5 3.5h3.5v13H5a2.5 2.5 0 0 1-2.5-2.5V6A2.5 2.5 0 0 1 5 3.5Z" fill="currentColor" stroke="none" />
      ) : (
        <line x1="8.5" y1="3.5" x2="8.5" y2="16.5" />
      )}
    </svg>
  );
}

function PanelBottomIcon({ active }: { active: boolean }) {
  return (
    <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="2.5" y="3.5" width="15" height="13" rx="2.5" />
      {active ? (
        <path d="M2.5 11.5h15V14a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 14v-2.5Z" fill="currentColor" stroke="none" />
      ) : (
        <line x1="2.5" y1="11.5" x2="17.5" y2="11.5" />
      )}
    </svg>
  );
}

function PanelRightIcon({ active }: { active: boolean }) {
  return (
    <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="2.5" y="3.5" width="15" height="13" rx="2.5" />
      {active ? (
        <path d="M11.5 3.5H15A2.5 2.5 0 0 1 17.5 6v8a2.5 2.5 0 0 1-2.5 2.5h-3.5v-13Z" fill="currentColor" stroke="none" />
      ) : (
        <line x1="11.5" y1="3.5" x2="11.5" y2="16.5" />
      )}
    </svg>
  );
}

interface TopBarProps {
  onResetSizes?: () => void;
}

export function TopBar({ onResetSizes }: TopBarProps) {
  const {
    projects,
    activeProjectId,
    activeTabId,
    showLeftSidebar,
    showBottomPanel,
    showAiPanel,
    setShowLeftSidebar,
    setShowBottomPanel,
    setShowAiPanel,
    resetLayout,
    openSettingsModal,
    openHelpModal,
    setShowCommandPalette,
    promptNewSqlFile,
    openScratchTab,
    openSqlFileFromDisk,
    saveActiveTab,
    setShowProjectModal,
    openConnectionModal,
    setStatusMessage,
  } = useWorkspaceStore();

  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [helpMenuOpen, setHelpMenuOpen] = useState(false);
  const fileMenuRef = useRef<HTMLDivElement>(null);
  const helpMenuRef = useRef<HTMLDivElement>(null);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const allPanelsOpen = showLeftSidebar && showBottomPanel && showAiPanel;

  useEffect(() => {
    if (!fileMenuOpen && !helpMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (fileMenuOpen && !fileMenuRef.current?.contains(e.target as Node)) {
        setFileMenuOpen(false);
      }
      if (helpMenuOpen && !helpMenuRef.current?.contains(e.target as Node)) {
        setHelpMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setFileMenuOpen(false);
        setHelpMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [fileMenuOpen, helpMenuOpen]);

  const handleToggleLayoutPreset = () => {
    if (allPanelsOpen) {
      // Compact focus layout: hide sidebars, keep editor + results
      setShowLeftSidebar(false);
      setShowAiPanel(false);
      setShowBottomPanel(true);
    } else {
      resetLayout();
      onResetSizes?.();
    }
  };

  return (
    <header className="flex h-9 shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-950 px-2.5 text-xs select-none">
      {/* Left: Brand + Quick File Menu */}
      <div className="flex items-center gap-1.5">
        <div className="flex items-center gap-1.5 pr-1 text-zinc-200">
          <Database className="h-3.5 w-3.5 text-sky-400" />
          <span className="font-semibold tracking-tight">DB Explorer</span>
        </div>

        <div ref={fileMenuRef} className="relative">
          <button
            type="button"
            onClick={() => setFileMenuOpen((v) => !v)}
            className={`rounded px-2 py-1 text-[11px] transition-colors ${
              fileMenuOpen
                ? 'bg-zinc-800 text-zinc-100'
                : 'text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-100'
            }`}
          >
            File
          </button>

          {fileMenuOpen && (
            <div className="absolute left-0 top-full z-[150] mt-1 w-60 rounded-md border border-zinc-700/90 bg-zinc-900 py-1 shadow-2xl">
              <button
                type="button"
                disabled={!activeProject}
                onClick={() => {
                  setFileMenuOpen(false);
                  void promptNewSqlFile();
                }}
                title={activeProject ? undefined : 'Create or select a project first'}
                className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <span className="flex items-center gap-2">
                  <FileCode2 className="h-3.5 w-3.5 text-sky-400" />
                  New SQL File…
                </span>
                <kbd className="text-[10px] text-zinc-500">Ctrl+N</kbd>
              </button>
              <button
                type="button"
                onClick={() => {
                  setFileMenuOpen(false);
                  openScratchTab();
                }}
                className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800"
              >
                <span className="flex items-center gap-2">
                  <Terminal className="h-3.5 w-3.5 text-amber-400" />
                  New Scratch Console
                </span>
                <kbd className="text-[10px] text-zinc-500">Ctrl+Shift+N</kbd>
              </button>
              <button
                type="button"
                disabled={!activeProject}
                onClick={() => {
                  setFileMenuOpen(false);
                  void openSqlFileFromDisk();
                }}
                title={activeProject ? undefined : 'Create or select a project first'}
                className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <span className="flex items-center gap-2">
                  <FolderOpen className="h-3.5 w-3.5 text-emerald-400" />
                  Open SQL File…
                </span>
                <kbd className="text-[10px] text-zinc-500">Ctrl+O</kbd>
              </button>
              <div className="my-1 border-t border-zinc-800" />
              <button
                type="button"
                disabled={!activeTabId}
                onClick={() => {
                  setFileMenuOpen(false);
                  void saveActiveTab('save');
                }}
                className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
              >
                <span className="flex items-center gap-2">
                  <Save className="h-3.5 w-3.5 text-zinc-400" />
                  Save
                </span>
                <kbd className="text-[10px] text-zinc-500">Ctrl+S</kbd>
              </button>
              <div className="my-1 border-t border-zinc-800" />
              <button
                type="button"
                onClick={() => {
                  setFileMenuOpen(false);
                  setShowProjectModal(true);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800"
              >
                <FolderPlus className="h-3.5 w-3.5 text-sky-400" />
                Manage Projects…
              </button>
              <button
                type="button"
                disabled={!activeProject}
                onClick={() => {
                  setFileMenuOpen(false);
                  openConnectionModal(null);
                }}
                title={activeProject ? undefined : 'Create or select a project first'}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <Plus className="h-3.5 w-3.5 text-emerald-400" />
                New Connection…
              </button>
              <div className="my-1 border-t border-zinc-800" />
              <button
                type="button"
                onClick={() => {
                  setFileMenuOpen(false);
                  openSettingsModal('general');
                }}
                className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800"
              >
                <span className="flex items-center gap-2">
                  <Settings className="h-3.5 w-3.5 text-zinc-400" />
                  Settings…
                </span>
                <kbd className="text-[10px] text-zinc-500">Ctrl+,</kbd>
              </button>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => openSettingsModal('general')}
          className="rounded px-2 py-1 text-[11px] text-zinc-400 transition-colors hover:bg-zinc-800/70 hover:text-zinc-100"
          title="Open Settings (Ctrl+,)"
        >
          Settings
        </button>

        <div ref={helpMenuRef} className="relative">
          <button
            type="button"
            onClick={() => {
              setFileMenuOpen(false);
              setHelpMenuOpen((v) => !v);
            }}
            className={`rounded px-2 py-1 text-[11px] transition-colors ${
              helpMenuOpen
                ? 'bg-zinc-800 text-zinc-100'
                : 'text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-100'
            }`}
            aria-haspopup="menu"
            aria-expanded={helpMenuOpen}
          >
            Help
          </button>

          {helpMenuOpen && (
            <div
              role="menu"
              className="absolute left-0 top-full z-[150] mt-1 w-60 rounded-md border border-zinc-700/90 bg-zinc-900 py-1 shadow-2xl"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setHelpMenuOpen(false);
                  openHelpModal(false);
                }}
                className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800"
              >
                <span className="flex items-center gap-2">
                  <HelpCircle className="h-3.5 w-3.5 text-sky-400" />
                  DB Explorer Help…
                </span>
                <kbd className="text-[10px] text-zinc-500">F1</kbd>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setHelpMenuOpen(false);
                  openHelpModal(true);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800"
              >
                <RefreshCw className="h-3.5 w-3.5 text-emerald-400" />
                Check for Updates…
              </button>
              <div className="my-1 border-t border-zinc-800" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setHelpMenuOpen(false);
                  void openExternalUrl(GITHUB_RELEASES_URL).catch((err) => {
                    const msg = err instanceof Error ? err.message : String(err);
                    setStatusMessage(`Could not open releases page: ${msg}`);
                  });
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800"
              >
                <ExternalLink className="h-3.5 w-3.5 text-zinc-400" />
                View Releases on GitHub
              </button>
            </div>
          )}
        </div>

        {activeProject && (
          <button
            type="button"
            onClick={() => setShowCommandPalette(true)}
            className="ml-2 hidden items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900/70 px-2.5 py-0.5 text-[11px] text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-200 md:flex"
            title="Quick Switcher (Ctrl+K)"
          >
            <Search className="h-3 w-3 text-zinc-500" />
            <span className="max-w-44 truncate">{activeProject.name}</span>
            <kbd className="ml-1 rounded bg-zinc-800 px-1 text-[9px] text-zinc-400">Ctrl+K</kbd>
          </button>
        )}
      </div>

      {/* Right: Layout Sidebar Toggle Controls + Settings */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={handleToggleLayoutPreset}
          className={`rounded p-1.5 transition-colors ${
            allPanelsOpen
              ? 'text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100'
              : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'
          }`}
          title={allPanelsOpen ? 'Switch to focus layout (hide sidebars)' : 'Restore all panels & default layout'}
          aria-label="Toggle workspace layout"
        >
          <LayoutSplitIcon active={allPanelsOpen} />
        </button>

        <button
          type="button"
          onClick={() => setShowLeftSidebar(!showLeftSidebar)}
          className={`rounded p-1.5 transition-colors ${
            showLeftSidebar
              ? 'text-zinc-200 hover:bg-zinc-800 hover:text-white'
              : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'
          }`}
          title={`${showLeftSidebar ? 'Hide' : 'Show'} Left Sidebar (Ctrl+B)`}
          aria-label="Toggle left sidebar"
          aria-pressed={showLeftSidebar}
        >
          <PanelLeftIcon active={showLeftSidebar} />
        </button>

        <button
          type="button"
          onClick={() => setShowBottomPanel(!showBottomPanel)}
          className={`rounded p-1.5 transition-colors ${
            showBottomPanel
              ? 'text-zinc-200 hover:bg-zinc-800 hover:text-white'
              : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'
          }`}
          title={`${showBottomPanel ? 'Hide' : 'Show'} Results Panel (Ctrl+J)`}
          aria-label="Toggle bottom results panel"
          aria-pressed={showBottomPanel}
        >
          <PanelBottomIcon active={showBottomPanel} />
        </button>

        <button
          type="button"
          onClick={() => setShowAiPanel(!showAiPanel)}
          className={`rounded p-1.5 transition-colors ${
            showAiPanel
              ? 'text-zinc-200 hover:bg-zinc-800 hover:text-white'
              : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'
          }`}
          title={`${showAiPanel ? 'Hide' : 'Show'} AI Assistant Sidebar (Ctrl+Shift+I)`}
          aria-label="Toggle AI assistant sidebar"
          aria-pressed={showAiPanel}
        >
          <PanelRightIcon active={showAiPanel} />
        </button>

        <div className="mx-1 h-4 w-px bg-zinc-800" />

        <button
          type="button"
          onClick={() => openSettingsModal('general')}
          className="rounded p-1.5 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
          title="Settings (Ctrl+,)"
          aria-label="Open settings"
        >
          <Settings className="h-3.5 w-3.5" />
        </button>
      </div>
    </header>
  );
}
