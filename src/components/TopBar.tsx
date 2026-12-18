import { useEffect, useRef, useState } from 'react';
import {
  AlignLeft,
  Check,
  Clipboard,
  Copy,
  Database,
  ExternalLink,
  FileCode2,
  FolderOpen,
  FolderPlus,
  HelpCircle,
  LogOut,
  Maximize,
  Play,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  Save,
  Scissors,
  Search,
  Settings,
  Square,
  Terminal,
  TextSelect,
  Undo2,
  Wrench,
  X,
} from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { formatKeybinding, isMacPlatform, type KeybindingActionId } from '../utils/keybindings';
import { isTauriRuntime } from '../utils/nativeDialogs';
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

type MenuId = 'file' | 'edit' | 'view' | 'query' | 'help';

interface TopBarProps {
  onResetSizes?: () => void;
  onMenuAction: (actionId: string) => void;
  devtoolsAvailable?: boolean;
}

export function TopBar({ onResetSizes, onMenuAction, devtoolsAvailable = false }: TopBarProps) {
  const {
    projects,
    activeProjectId,
    tabs,
    activeTabId,
    showLeftSidebar,
    showBottomPanel,
    showAiPanel,
    showEditorToolbar,
    keybindings,
    setShowLeftSidebar,
    setShowBottomPanel,
    setShowAiPanel,
    resetLayout,
    openSettingsModal,
    setShowCommandPalette,
    setStatusMessage,
  } = useWorkspaceStore();

  const [openMenu, setOpenMenu] = useState<MenuId | null>(null);
  const menuBarRef = useRef<HTMLDivElement>(null);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;
  const allPanelsOpen = showLeftSidebar && showBottomPanel;
  const isDesktop = isTauriRuntime();
  const isMac = isMacPlatform();
  const windowsDesktop = isDesktop && /Windows/i.test(navigator.userAgent);
  // On macOS desktop, the OS top menu bar holds File/Edit/View/Query/Help;
  // on Windows/Linux (and browser dev mode), show them in-app instead of a double menu bar.
  const showInAppMenus = !(isDesktop && isMac);

  const kbd = (id: KeybindingActionId) => formatKeybinding(keybindings[id], isMac);

  useEffect(() => {
    if (!openMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (!menuBarRef.current?.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
      }
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openMenu]);

  const runAction = (actionId: string) => {
    setOpenMenu(null);
    onMenuAction(actionId);
  };

  const handleToggleLayoutPreset = () => {
    if (allPanelsOpen) {
      setShowLeftSidebar(false);
      setShowAiPanel(false);
      setShowBottomPanel(true);
    } else {
      resetLayout();
      onResetSizes?.();
    }
  };

  const menuButtonClass = (id: MenuId) =>
    `rounded px-2 py-1 text-[11px] transition-colors ${
      openMenu === id
        ? 'bg-zinc-800 text-zinc-100'
        : 'text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-100'
    }`;

  const itemClass =
    'flex w-full items-center justify-between gap-4 px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent';

  const quickOpenKbd = kbd('view-command-palette');
  const settingsKbd = kbd('open-settings');
  const sidebarKbd = kbd('view-toggle-sidebar');
  const resultsKbd = kbd('view-toggle-results');
  const toolbarKbd = kbd('view-toggle-toolbar');
  const aiKbd = kbd('view-toggle-ai');

  return (
    <header className="flex h-9 shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-950 px-2.5 text-xs select-none">
      {/* Left: Brand + Unified Menu Bar */}
      <div className="flex items-center gap-1">
        {!windowsDesktop && (
          <div className="flex items-center gap-1.5 pr-1.5 text-zinc-200">
            <Database className="h-3.5 w-3.5 text-sky-400" />
            <span className="font-semibold tracking-tight">DB Explorer</span>
          </div>
        )}

        {showInAppMenus && (
        <nav ref={menuBarRef} className="flex items-center gap-0.5" aria-label="Main menu">
          {/* File Menu */}
          <div className="relative">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setOpenMenu((m) => (m === 'file' ? null : 'file'))}
              onMouseEnter={() => { if (openMenu) setOpenMenu('file'); }}
              className={menuButtonClass('file')}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'file'}
            >
              File
            </button>
            {openMenu === 'file' && (
              <div
                role="menu"
                className="absolute left-0 top-full z-[150] mt-1 w-64 rounded-md border border-zinc-700/90 bg-zinc-900 py-1 shadow-2xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeProject}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('file-new')}
                  title={activeProject ? undefined : 'Create or select a project first'}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <FileCode2 className="h-3.5 w-3.5 text-sky-400" />
                    New SQL File…
                  </span>
                  {kbd('file-new') && <kbd className="text-[10px] text-zinc-500">{kbd('file-new')}</kbd>}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('file-new-scratch')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Terminal className="h-3.5 w-3.5 text-amber-400" />
                    New Scratch Console
                  </span>
                  {kbd('file-new-scratch') && <kbd className="text-[10px] text-zinc-500">{kbd('file-new-scratch')}</kbd>}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeProject}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('file-open')}
                  title={activeProject ? undefined : 'Create or select a project first'}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <FolderOpen className="h-3.5 w-3.5 text-emerald-400" />
                    Open SQL File…
                  </span>
                  {kbd('file-open') && <kbd className="text-[10px] text-zinc-500">{kbd('file-open')}</kbd>}
                </button>
                <div className="my-1 border-t border-zinc-800" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeTabId}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('file-save')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Save className="h-3.5 w-3.5 text-zinc-400" />
                    Save
                  </span>
                  {kbd('file-save') && <kbd className="text-[10px] text-zinc-500">{kbd('file-save')}</kbd>}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeTabId}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('file-close-tab')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <X className="h-3.5 w-3.5 text-zinc-400" />
                    Close Tab
                  </span>
                  {kbd('file-close-tab') && <kbd className="text-[10px] text-zinc-500">{kbd('file-close-tab')}</kbd>}
                </button>
                <div className="my-1 border-t border-zinc-800" />
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('project-manage')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <FolderPlus className="h-3.5 w-3.5 text-sky-400" />
                    Manage Projects…
                  </span>
                  {kbd('project-manage') && <kbd className="text-[10px] text-zinc-500">{kbd('project-manage')}</kbd>}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeProject}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('connection-new')}
                  title={activeProject ? undefined : 'Create or select a project first'}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Plus className="h-3.5 w-3.5 text-emerald-400" />
                    New Connection…
                  </span>
                  {kbd('connection-new') && <kbd className="text-[10px] text-zinc-500">{kbd('connection-new')}</kbd>}
                </button>
                <div className="my-1 border-t border-zinc-800" />
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('open-settings')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Settings className="h-3.5 w-3.5 text-zinc-400" />
                    Settings…
                  </span>
                  {settingsKbd && <kbd className="text-[10px] text-zinc-500">{settingsKbd}</kbd>}
                </button>
                {isDesktop && (
                  <>
                    <div className="my-1 border-t border-zinc-800" />
                    <button
                      type="button"
                      role="menuitem"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => runAction('app-exit')}
                      className={itemClass}
                    >
                      <span className="flex items-center gap-2">
                        <LogOut className="h-3.5 w-3.5 text-zinc-400" />
                        Exit
                      </span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Edit Menu */}
          <div className="relative">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setOpenMenu((m) => (m === 'edit' ? null : 'edit'))}
              onMouseEnter={() => { if (openMenu) setOpenMenu('edit'); }}
              className={menuButtonClass('edit')}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'edit'}
            >
              Edit
            </button>
            {openMenu === 'edit' && (
              <div
                role="menu"
                className="absolute left-0 top-full z-[150] mt-1 w-56 rounded-md border border-zinc-700/90 bg-zinc-900 py-1 shadow-2xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('edit-undo')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Undo2 className="h-3.5 w-3.5 text-zinc-400" />
                    Undo
                  </span>
                  <kbd className="text-[10px] text-zinc-500">{isMac ? '⌘Z' : 'Ctrl+Z'}</kbd>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('edit-redo')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Redo2 className="h-3.5 w-3.5 text-zinc-400" />
                    Redo
                  </span>
                  <kbd className="text-[10px] text-zinc-500">{isMac ? '⌘⇧Z' : 'Ctrl+Y'}</kbd>
                </button>
                <div className="my-1 border-t border-zinc-800" />
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('edit-cut')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Scissors className="h-3.5 w-3.5 text-zinc-400" />
                    Cut
                  </span>
                  <kbd className="text-[10px] text-zinc-500">{isMac ? '⌘X' : 'Ctrl+X'}</kbd>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('edit-copy')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Copy className="h-3.5 w-3.5 text-zinc-400" />
                    Copy
                  </span>
                  <kbd className="text-[10px] text-zinc-500">{isMac ? '⌘C' : 'Ctrl+C'}</kbd>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('edit-paste')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Clipboard className="h-3.5 w-3.5 text-zinc-400" />
                    Paste
                  </span>
                  <kbd className="text-[10px] text-zinc-500">{isMac ? '⌘V' : 'Ctrl+V'}</kbd>
                </button>
                <div className="my-1 border-t border-zinc-800" />
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('edit-select-all')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <TextSelect className="h-3.5 w-3.5 text-zinc-400" />
                    Select All
                  </span>
                  <kbd className="text-[10px] text-zinc-500">{isMac ? '⌘A' : 'Ctrl+A'}</kbd>
                </button>
              </div>
            )}
          </div>

          {/* View Menu */}
          <div className="relative">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setOpenMenu((m) => (m === 'view' ? null : 'view'))}
              onMouseEnter={() => { if (openMenu) setOpenMenu('view'); }}
              className={menuButtonClass('view')}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'view'}
            >
              View
            </button>
            {openMenu === 'view' && (
              <div
                role="menu"
                className="absolute left-0 top-full z-[150] mt-1 w-64 rounded-md border border-zinc-700/90 bg-zinc-900 py-1 shadow-2xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('view-command-palette')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Search className="h-3.5 w-3.5 text-sky-400" />
                    Command Palette…
                  </span>
                  {quickOpenKbd && <kbd className="text-[10px] text-zinc-500">{quickOpenKbd}</kbd>}
                </button>
                <div className="my-1 border-t border-zinc-800" />
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={showLeftSidebar}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('view-toggle-sidebar')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <span className="flex h-3.5 w-3.5 items-center justify-center">
                      {showLeftSidebar && <Check className="h-3.5 w-3.5 text-sky-400" />}
                    </span>
                    Toggle Left Sidebar
                  </span>
                  {sidebarKbd && <kbd className="text-[10px] text-zinc-500">{sidebarKbd}</kbd>}
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={showBottomPanel}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('view-toggle-results')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <span className="flex h-3.5 w-3.5 items-center justify-center">
                      {showBottomPanel && <Check className="h-3.5 w-3.5 text-sky-400" />}
                    </span>
                    Toggle Results Panel
                  </span>
                  {resultsKbd && <kbd className="text-[10px] text-zinc-500">{resultsKbd}</kbd>}
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={showAiPanel}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('view-toggle-ai')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <span className="flex h-3.5 w-3.5 items-center justify-center">
                      {showAiPanel && <Check className="h-3.5 w-3.5 text-sky-400" />}
                    </span>
                    Toggle AI Assistant
                  </span>
                  {aiKbd && <kbd className="text-[10px] text-zinc-500">{aiKbd}</kbd>}
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={showEditorToolbar}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('view-toggle-toolbar')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <span className="flex h-3.5 w-3.5 items-center justify-center">
                      {showEditorToolbar && <Check className="h-3.5 w-3.5 text-sky-400" />}
                    </span>
                    Toggle Tab Button Bar
                  </span>
                  {toolbarKbd && <kbd className="text-[10px] text-zinc-500">{toolbarKbd}</kbd>}
                </button>
                <div className="my-1 border-t border-zinc-800" />
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('view-reset-layout')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <RotateCcw className="h-3.5 w-3.5 text-zinc-400" />
                    Reset Layout
                  </span>
                  {kbd('view-reset-layout') && <kbd className="text-[10px] text-zinc-500">{kbd('view-reset-layout')}</kbd>}
                </button>
                <div className="my-1 border-t border-zinc-800" />
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('view-fullscreen')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Maximize className="h-3.5 w-3.5 text-zinc-400" />
                    Toggle Full Screen
                  </span>
                  {kbd('view-fullscreen') && <kbd className="text-[10px] text-zinc-500">{kbd('view-fullscreen')}</kbd>}
                </button>
                {devtoolsAvailable && (
                  <>
                    <div className="my-1 border-t border-zinc-800" />
                    <button
                      type="button"
                      role="menuitem"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => runAction('view-devtools')}
                      className={itemClass}
                    >
                      <span className="flex items-center gap-2">
                        <Wrench className="h-3.5 w-3.5 text-amber-400" />
                        Open Developer Tools
                      </span>
                      <kbd className="text-[10px] text-zinc-500">F12</kbd>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Query Menu */}
          <div className="relative">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setOpenMenu((m) => (m === 'query' ? null : 'query'))}
              onMouseEnter={() => { if (openMenu) setOpenMenu('query'); }}
              className={menuButtonClass('query')}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'query'}
            >
              Query
            </button>
            {openMenu === 'query' && (
              <div
                role="menu"
                className="absolute left-0 top-full z-[150] mt-1 w-64 rounded-md border border-zinc-700/90 bg-zinc-900 py-1 shadow-2xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeTab || !activeTab.connectionId || activeTab.isExecuting}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('query-run')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Play className="h-3.5 w-3.5 text-emerald-400" />
                    Run Query
                  </span>
                  {kbd('query-run') && <kbd className="text-[10px] text-zinc-500">{kbd('query-run')}</kbd>}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeTab?.isExecuting}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('query-cancel')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <Square className="h-3.5 w-3.5 text-red-400" />
                    Cancel Running Query
                  </span>
                  {kbd('query-cancel') && <kbd className="text-[10px] text-zinc-500">{kbd('query-cancel')}</kbd>}
                </button>
                <div className="my-1 border-t border-zinc-800" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeTab}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('query-format')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <AlignLeft className="h-3.5 w-3.5 text-sky-400" />
                    Format SQL
                  </span>
                  {kbd('query-format') && <kbd className="text-[10px] text-zinc-500">{kbd('query-format')}</kbd>}
                </button>
              </div>
            )}
          </div>

          {/* Help Menu */}
          <div className="relative">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setOpenMenu((m) => (m === 'help' ? null : 'help'))}
              onMouseEnter={() => { if (openMenu) setOpenMenu('help'); }}
              className={menuButtonClass('help')}
              aria-haspopup="menu"
              aria-expanded={openMenu === 'help'}
            >
              Help
            </button>
            {openMenu === 'help' && (
              <div
                role="menu"
                className="absolute left-0 top-full z-[150] mt-1 w-64 rounded-md border border-zinc-700/90 bg-zinc-900 py-1 shadow-2xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('help-open')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <HelpCircle className="h-3.5 w-3.5 text-sky-400" />
                    DB Explorer Help…
                  </span>
                  {kbd('help-open') && <kbd className="text-[10px] text-zinc-500">{kbd('help-open')}</kbd>}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => runAction('help-check-updates')}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <RefreshCw className="h-3.5 w-3.5 text-emerald-400" />
                    Check for Updates…
                  </span>
                  {kbd('help-check-updates') && <kbd className="text-[10px] text-zinc-500">{kbd('help-check-updates')}</kbd>}
                </button>
                <div className="my-1 border-t border-zinc-800" />
                {isDesktop && (
                  <button
                    type="button"
                    role="menuitem"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => runAction('open-log-folder')}
                    className={itemClass}
                  >
                    <span className="flex items-center gap-2">
                      <FolderOpen className="h-3.5 w-3.5 text-zinc-400" />
                      Open Log Folder
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setOpenMenu(null);
                    void openExternalUrl(GITHUB_RELEASES_URL).catch((err) => {
                      const msg = err instanceof Error ? err.message : String(err);
                      setStatusMessage(`Could not open releases page: ${msg}`);
                    });
                  }}
                  className={itemClass}
                >
                  <span className="flex items-center gap-2">
                    <ExternalLink className="h-3.5 w-3.5 text-zinc-400" />
                    View Releases on GitHub
                  </span>
                </button>
              </div>
            )}
          </div>
        </nav>
        )}

        {activeProject && (
          <button
            type="button"
            onClick={() => setShowCommandPalette(true)}
            className="ml-2 hidden items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900/70 px-2.5 py-0.5 text-[11px] text-zinc-400 transition-colors hover:border-zinc-700 hover:text-zinc-200 md:flex"
            title={`Quick Switcher${quickOpenKbd ? ` (${quickOpenKbd})` : ''}`}
          >
            <Search className="h-3 w-3 text-zinc-500" />
            <span className="max-w-44 truncate">{activeProject.name}</span>
            {quickOpenKbd && <kbd className="ml-1 rounded bg-zinc-800 px-1 text-[9px] text-zinc-400">{quickOpenKbd}</kbd>}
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
          title={`${showLeftSidebar ? 'Hide' : 'Show'} Left Sidebar${sidebarKbd ? ` (${sidebarKbd})` : ''}`}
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
          title={`${showBottomPanel ? 'Hide' : 'Show'} Results Panel${resultsKbd ? ` (${resultsKbd})` : ''}`}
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
          title={`${showAiPanel ? 'Hide' : 'Show'} AI Assistant Sidebar${aiKbd ? ` (${aiKbd})` : ''}`}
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
          title={`Settings${settingsKbd ? ` (${settingsKbd})` : ''}`}
          aria-label="Open settings"
        >
          <Settings className="h-3.5 w-3.5" />
        </button>
      </div>
    </header>
  );
}
