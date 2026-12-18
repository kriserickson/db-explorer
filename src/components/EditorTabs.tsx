import { useCallback, useState } from 'react';
import { FileCode2, FileText, Pin, Plus, Terminal, X } from 'lucide-react';
import {
  PROJECTLESS_WORKSPACE_KEY,
  tabHistoryTarget,
  useWorkspaceStore,
  type EditorTab,
  type WorkspaceState,
} from '../store/useWorkspaceStore';
import { getVisibleDatabases, isMultiDatabaseKind } from '../utils/databaseVisibility';
import { formatKeybinding, isMacPlatform } from '../utils/keybindings';
import { isTauriRuntime } from '../utils/nativeDialogs';
import { performTabPathAction, resolveTabFullPath, resolveTabRelativePath } from '../utils/tabPaths';
import { ContextMenu, type MenuAnchor, type MenuItem } from './ContextMenu';

interface EditorTabsProps {
  onRun: (tabId: string) => void;
  onExplain: (tabId: string) => void;
}

function tabMenu(state: WorkspaceState, tab: EditorTab, { onRun, onExplain }: EditorTabsProps): MenuItem[] {
  const { activeProjectId, projects, tabs, databasesByConn, keybindings } = state;
  const project = projects.find((p) => p.id === activeProjectId);
  const conn = project?.connections.find((c) => c.id === tab.connectionId);
  const databases = conn && isMultiDatabaseKind(conn.kind)
    ? getVisibleDatabases(conn, databasesByConn[conn.id], tab.database) : [];
  const id = tab.tabId;
  const path = resolveTabFullPath(project?.rootPath, tab);
  const noPath = path ? undefined : 'Save the scratch console first to get a file path';
  const history = tabHistoryTarget(activeProjectId ?? PROJECTLESS_WORKSPACE_KEY, tab);
  const busy = tab.isExecuting ? 'Query is currently executing' : undefined;
  const empty = tab.content.trim() ? undefined : 'SQL editor is empty';
  const noQuery = !conn ? 'Select a connection first' : busy ?? empty;
  const session = tab.sessionStatus;
  const unpinned = tabs.filter((t) => !t.isPinned);
  const items: MenuItem[] = [
    { label: 'Close', shortcut: formatKeybinding(keybindings['file-close-tab']), action: () => state.closeTab(id) },
    {
      label: 'Close Others', action: () => state.closeOtherTabs(id),
      disabledReason: unpinned.some((t) => t !== tab) ? undefined : 'No other unpinned tabs to close',
    },
    {
      label: 'Close to the Right', action: () => state.closeTabsToRight(id),
      disabledReason: tabs.slice(tabs.indexOf(tab) + 1).some((t) => !t.isPinned)
        ? undefined : 'No unpinned tabs to the right',
    },
    {
      label: 'Close Saved', action: state.closeSavedTabs,
      disabledReason: unpinned.some((t) => (t.fileId || t.externalPath) && !t.isDirty && !t.sessionStatus?.inTransaction)
        ? undefined : 'No saved unpinned tabs to close',
    },
    {
      label: 'Close All', action: state.closeAllTabs,
      disabledReason: unpinned.length ? undefined : 'No unpinned tabs to close',
    },
    { label: 'sep-close', separator: true },
    {
      label: 'Copy Path', disabledReason: noPath,
      action: () => performTabPathAction(tab, 'copy'),
    },
    {
      label: 'Copy Relative Path',
      disabledReason: resolveTabRelativePath(tab) ? undefined
        : tab.externalPath ? 'External file is outside the project folder' : 'Save the scratch console first',
      action: () => performTabPathAction(tab, 'relative'),
    },
    { label: 'sep-path', separator: true },
    {
      label: isMacPlatform() ? 'Reveal in Finder' : 'Reveal in File Explorer',
      disabledReason: noPath ?? (isTauriRuntime() ? undefined : 'Available in desktop app'),
      action: () => performTabPathAction(tab, 'reveal'),
    },
    {
      label: 'Reveal in Explorer View',
      disabledReason: tab.fileId ? undefined : 'Only tracked project SQL files appear in Explorer View',
      action: () => { if (tab.fileId) state.revealFileInExplorer(tab.fileId); },
    },
    { label: 'sep-reveal', separator: true },
    {
      label: 'History', disabledReason: history ? undefined : 'History unavailable for this tab',
      action: () => { if (history) state.openHistoryModal(history); },
    },
    { label: tab.isPinned ? 'Unpin' : 'Pin', action: () => state.togglePinTab(id) },
    { label: 'sep-toolbar', separator: true },
    tab.isExecuting
      ? { label: 'Cancel Query', destructive: true, action: () => state.cancelActiveQuery(id) }
      : { label: 'Run', shortcut: formatKeybinding(keybindings['query-run']), disabledReason: noQuery, action: () => onRun(id) },
    { label: 'Explain', disabledReason: noQuery, action: () => onExplain(id) },
  ];

  if (conn && !conn.readOnly) {
    if (session?.inTransaction) {
      items.push({
        label: 'Commit', disabledReason: busy ?? (session.transactionAborted ? 'Rollback required' : undefined),
        action: () => state.executeTabTransactionAction('commit', undefined, id),
      }, {
        label: 'Rollback', destructive: true, disabledReason: busy,
        action: () => state.executeTabTransactionAction('rollback', undefined, id),
      });
    } else {
      items.push({ label: 'Begin Tx', disabledReason: busy, action: () => state.executeTabTransactionAction('begin', undefined, id) });
    }
    if (session?.isOpen) items.push({ label: 'Reset Session', disabledReason: busy, action: () => state.resetTabSession(id) });
  }

  items.push(
    { label: 'Save', shortcut: formatKeybinding(keybindings['file-save']), action: () => state.saveTab(id) },
    { label: 'Format', shortcut: formatKeybinding(keybindings['query-format']), disabledReason: empty, action: () => state.formatTabSql(id) },
    {
      label: 'Checkpoint', disabledReason: history ? undefined : 'Checkpoints unavailable for this tab',
      action: () => state.createManualCheckpoint({ tabId: id }),
    },
    {
      label: 'Connection', disabledReason: busy,
      children: [
        { label: 'No connection', checked: !tab.connectionId, action: () => state.setTabConnection(id, null) },
        ...(project?.connections ?? []).map((c) => ({
          label: `${c.name} (${c.kind})`, checked: tab.connectionId === c.id,
          action: () => state.setTabConnection(id, c.id),
        })),
      ],
    },
  );
  if (databases.length) items.push({
    label: 'Database', disabledReason: busy,
    children: databases.map((db) => ({
      label: db, checked: (tab.database ?? conn?.database) === db, action: () => state.setTabDatabase(id, db),
    })),
  });
  return items;
}

export function EditorTabs(props: EditorTabsProps) {
  const state = useWorkspaceStore();
  const { tabs, activeTabId, setActiveTab, closeTab, openScratchTab, togglePinTab } = state;
  const [menu, setMenu] = useState<{ tabId: string; anchor: MenuAnchor } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const target = menu && tabs.find((tab) => tab.tabId === menu.tabId);
  const closeShortcut = formatKeybinding(state.keybindings['file-close-tab']);

  return (
    <div className="flex h-8 shrink-0 items-center overflow-x-auto border-b border-zinc-800 bg-zinc-950 text-xs select-none">
      {tabs.map((tab) => {
        const isActive = tab.tabId === activeTabId;
        return (
          <div
            key={tab.tabId}
            tabIndex={0}
            aria-haspopup="menu"
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setMenu({ tabId: tab.tabId, anchor: { x: event.clientX, y: event.clientY, element: event.currentTarget } });
            }}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                setActiveTab(tab.tabId);
              } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault();
                event.stopPropagation();
                const rect = event.currentTarget.getBoundingClientRect();
                setMenu({ tabId: tab.tabId, anchor: { x: rect.left, y: rect.bottom, element: event.currentTarget } });
              }
            }}
            onClick={() => setActiveTab(tab.tabId)}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                if (!tab.isPinned) void closeTab(tab.tabId);
              }
            }}
            className={`group flex h-full max-w-52 shrink-0 cursor-pointer items-center gap-1.5 border-r border-zinc-800/80 px-2.5 transition-colors ${
              isActive
                ? 'border-t-2 border-t-sky-500 bg-zinc-900 text-zinc-100'
                : 'bg-zinc-950 text-zinc-400 hover:bg-zinc-900/60 hover:text-zinc-200'
            }`}
            title={
              tab.relativePath ??
              (tab.externalPath ? `External file: ${tab.externalPath}` : 'Scratch SQL Console (Ctrl+S to save as project file)')
            }
          >
            {tab.fileId ? (
              <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-400" />
            ) : tab.externalPath ? (
              <FileText className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            ) : (
              <Terminal className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            )}
            <span className="truncate">{tab.title}</span>
            {tab.sessionStatus?.inTransaction && (
              <span
                className={`shrink-0 rounded px-1 py-0.25 text-[9px] font-semibold uppercase ${
                  tab.sessionStatus.transactionAborted
                    ? 'bg-red-500/20 text-red-300'
                    : 'bg-amber-500/20 text-amber-300'
                }`}
                title={
                  tab.sessionStatus.transactionAborted
                    ? 'Aborted transaction (ROLLBACK required)'
                    : 'Active uncommitted transaction'
                }
              >
                TX
              </span>
            )}
            {tab.isDirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" title="Unsaved changes" />}
            <button
              type="button"
              aria-label={`${tab.isPinned ? 'Unpin' : 'Close'} ${tab.title}`}
              onClick={(e) => {
                e.stopPropagation();
                if (tab.isPinned) togglePinTab(tab.tabId);
                else void closeTab(tab.tabId);
              }}
              className="ml-0.5 rounded p-0.5 text-zinc-500 opacity-60 hover:bg-zinc-700 hover:text-zinc-100 group-hover:opacity-100"
              title={tab.isPinned ? 'Unpin tab' : closeShortcut ? `Close tab (${closeShortcut})` : 'Close tab'}
            >
              {tab.isPinned ? <Pin className="h-3 w-3 text-sky-400" /> : <X className="h-3 w-3" />}
            </button>
          </div>
        );
      })}

      <button
        onClick={() => openScratchTab()}
        className="flex h-full items-center gap-1 px-2.5 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100"
        title="New scratch SQL console"
      >
        <Plus className="h-3.5 w-3.5" />
      </button>
      {menu && target && <ContextMenu anchor={menu.anchor} items={tabMenu(state, target, props)} close={closeMenu} />}
    </div>
  );
}
