import { useEffect, useMemo, useState } from 'react';
import { Database, FileCode2, FolderOpen, FolderPlus, HelpCircle, KeyRound, Plus, RefreshCw, Search, Settings, Table2, Terminal } from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { formatKeybinding, type KeybindingActionId } from '../utils/keybindings';
import { buildPreviewTableSql } from '../utils/sqlFormatting';

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  subtitle?: string;
  icon: 'file' | 'conn' | 'table' | 'action' | 'ssh' | 'project' | 'console' | 'open' | 'settings' | 'help' | 'updates';
  run: () => void;
}

export function CommandPalette() {
  const {
    showCommandPalette,
    setShowCommandPalette,
    projects,
    activeProjectId,
    schemas,
    openFile,
    openScratchTab,
    promptNewSqlFile,
    openSqlFileFromDisk,
    setActiveTabConnection,
    runActiveQuery,
    formatActiveSql,
    openConnectionModal,
    openSettingsModal,
    openHelpModal,
    setShowProjectModal,
    setShowSshModal,
    keybindings,
  } = useWorkspaceStore();

  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];

    if (activeProject) {
      for (const file of activeProject.files) {
        const tagText = file.tags.length ? ` · #${file.tags.join(' #')}` : '';
        list.push({
          id: `file:${file.id}`,
          group: 'SQL Files',
          label: file.displayName,
          subtitle: `${file.folder ? `[${file.folder}] ` : ''}${file.relativePath}${tagText}`,
          icon: 'file',
          run: () => void openFile(activeProject.id, file.id),
        });
      }

      for (const conn of activeProject.connections) {
        list.push({
          id: `conn:${conn.id}`,
          group: 'Connections',
          label: conn.name,
          subtitle: `${conn.kind}${conn.host ? ` · ${conn.host}` : ''}${conn.database ? ` / ${conn.database}` : ''}`,
          icon: 'conn',
          run: () => setActiveTabConnection(conn.id),
        });
      }
    }

    const seenTables = new Set<string>();
    for (const schema of Object.values(schemas)) {
      for (const obj of schema.objects) {
        const dedupeKey = `${schema.connectionId}:${schema.databaseName}:${obj.schema}.${obj.name}`;
        if (seenTables.has(dedupeKey)) continue;
        seenTables.add(dedupeKey);
        list.push({
          id: `tbl:${dedupeKey}`,
          group: 'Tables & Views',
          label: obj.name,
          subtitle: `${schema.databaseName} · ${obj.schema} (${obj.objectType}, ${obj.columns.length} cols)`,
          icon: 'table',
          run: () => {
            const sql = buildPreviewTableSql(schema.kind, obj.schema, obj.name);
            openScratchTab({
              title: obj.name,
              content: sql,
              connectionId: schema.connectionId,
              database: schema.databaseName,
            });
            void runActiveQuery(sql, { connectionId: schema.connectionId, database: schema.databaseName });
          },
        });
      }
    }

    const fmt = (id: KeybindingActionId) => {
      const s = formatKeybinding(keybindings[id]);
      return s ? ` (${s})` : '';
    };

    list.push({
      id: 'act:toggle-toolbar',
      group: 'Actions',
      label: 'Toggle Tab Button Bar',
      subtitle: `Show or hide the editor toolbar${fmt('view-toggle-toolbar')}`,
      icon: 'action',
      run: () => {
        const state = useWorkspaceStore.getState();
        state.setShowEditorToolbar(!state.showEditorToolbar);
      },
    });

    list.push({
      id: 'act:format-sql',
      group: 'Actions',
      label: 'Format SQL',
      subtitle: `Cleanly format the active SQL editor query${fmt('query-format')}`,
      icon: 'action',
      run: () => formatActiveSql(),
    });

    list.push({
      id: 'act:console',
      group: 'Actions',
      label: 'New Scratch SQL Console',
      subtitle: `Open a new untitled query tab${fmt('file-new-scratch')}`,
      icon: 'console',
      run: () => openScratchTab(),
    });

    if (activeProject) {
      list.push(
        {
          id: 'act:new-file',
          group: 'Actions',
          label: 'New Named SQL File…',
          subtitle: `Create a tracked .sql file in the current project${fmt('file-new')}`,
          icon: 'action',
          run: () => void promptNewSqlFile(),
        },
        {
          id: 'act:open-file',
          group: 'Actions',
          label: 'Open SQL File from Disk…',
          subtitle: `Open any .sql file (prompts to import if outside current project)${fmt('file-open')}`,
          icon: 'open',
          run: () => void openSqlFileFromDisk(),
        },
        {
          id: 'act:new-conn',
          group: 'Actions',
          label: 'Add Database Connection…',
          subtitle: 'SQL Server / LocalDB / Azure SQL, Postgres, MySQL, Firebird, SQLite',
          icon: 'conn',
          run: () => openConnectionModal(null),
        },
        {
          id: 'act:ssh',
          group: 'Actions',
          label: 'Manage Reusable SSH Tunnel Profiles…',
          subtitle: 'Create, test, or edit bastion SSH configs',
          icon: 'ssh',
          run: () => setShowSshModal(true),
        }
      );
    }

    list.push(
      {
        id: 'act:settings',
        group: 'Actions',
        label: 'Settings…',
        subtitle: `General workspace, editor, keybindings, and AI provider settings${fmt('open-settings')}`,
        icon: 'settings',
        run: () => openSettingsModal('general'),
      },
      {
        id: 'act:keybindings',
        group: 'Actions',
        label: 'Keyboard Shortcuts…',
        subtitle: 'Customize all keyboard bindings in Settings',
        icon: 'settings',
        run: () => openSettingsModal('keybindings'),
      },
      {
        id: 'act:ai-settings',
        group: 'Actions',
        label: 'AI Assistant Settings…',
        subtitle: 'Configure OpenAI, Anthropic, Gemini, OpenRouter, or OpenAI-compatible models',
        icon: 'settings',
        run: () => openSettingsModal('ai'),
      },
      {
        id: 'act:project',
        group: 'Actions',
        label: 'Manage / Create Projects…',
        subtitle: `Open or create a local SQL project folder${fmt('project-manage')}`,
        icon: 'project',
        run: () => setShowProjectModal(true),
      },
      {
        id: 'act:help',
        group: 'Actions',
        label: 'DB Explorer Help…',
        subtitle: `Search guides, troubleshooting and keyboard shortcuts${fmt('help-open')}`,
        icon: 'help',
        run: () => openHelpModal('help'),
      },
      {
        id: 'act:check-updates',
        group: 'Actions',
        label: 'Check for Updates…',
        subtitle: 'Check GitHub Releases and install updates',
        icon: 'updates',
        run: () => openHelpModal('updates'),
      }
    );

    const q = query.trim().toLowerCase();
    if (!q) return list.slice(0, 30);
    return list
      .filter((item) => `${item.label} ${item.subtitle ?? ''} ${item.group}`.toLowerCase().includes(q))
      .slice(0, 30);
  }, [
    activeProject,
    schemas,
    query,
    openFile,
    openScratchTab,
    promptNewSqlFile,
    openSqlFileFromDisk,
    setActiveTabConnection,
    runActiveQuery,
    formatActiveSql,
    openConnectionModal,
    openSettingsModal,
    openHelpModal,
    setShowProjectModal,
    setShowSshModal,
    keybindings,
  ]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, showCommandPalette]);

  if (!showCommandPalette) return null;

  const execute = (item: PaletteItem | undefined) => {
    if (!item) return;
    setShowCommandPalette(false);
    setQuery('');
    item.run();
  };

  const renderIcon = (kind: PaletteItem['icon']) => {
    switch (kind) {
      case 'file':
        return <FileCode2 className="h-3.5 w-3.5 text-sky-400" />;
      case 'conn':
        return <Database className="h-3.5 w-3.5 text-emerald-400" />;
      case 'table':
        return <Table2 className="h-3.5 w-3.5 text-amber-400" />;
      case 'ssh':
        return <KeyRound className="h-3.5 w-3.5 text-violet-400" />;
      case 'project':
        return <FolderPlus className="h-3.5 w-3.5 text-sky-300" />;
      case 'console':
        return <Terminal className="h-3.5 w-3.5 text-amber-300" />;
      case 'open':
        return <FolderOpen className="h-3.5 w-3.5 text-emerald-300" />;
      case 'settings':
        return <Settings className="h-3.5 w-3.5 text-zinc-300" />;
      case 'help':
        return <HelpCircle className="h-3.5 w-3.5 text-sky-400" />;
      case 'updates':
        return <RefreshCw className="h-3.5 w-3.5 text-emerald-400" />;
      default:
        return <Plus className="h-3.5 w-3.5 text-zinc-300" />;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-20 backdrop-blur-xs"
      onClick={() => setShowCommandPalette(false)}
    >
      <div
        className="w-full max-w-xl overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2.5">
          <Search className="h-4 w-4 text-zinc-400" />
          <input
            autoFocus
            className="flex-1 bg-transparent text-sm text-zinc-100 outline-none placeholder:text-zinc-500"
            placeholder="Jump to SQL file, tag, table, connection, or action…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIndex((i) => Math.min(i + 1, Math.max(0, items.length - 1)));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIndex((i) => Math.max(i - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                execute(items[selectedIndex]);
              } else if (e.key === 'Escape') {
                setShowCommandPalette(false);
              }
            }}
          />
          <kbd className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">ESC</kbd>
        </div>

        <div className="max-h-96 overflow-y-auto py-1">
          {items.length === 0 && <div className="px-4 py-6 text-center text-xs text-zinc-500">No matches found.</div>}
          {items.map((item, idx) => (
            <button
              key={item.id}
              onClick={() => execute(item)}
              onMouseEnter={() => setSelectedIndex(idx)}
              className={`flex w-full items-center justify-between px-3 py-2 text-left text-xs ${
                idx === selectedIndex ? 'bg-sky-600/25 text-zinc-100' : 'text-zinc-300 hover:bg-zinc-900'
              }`}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                {renderIcon(item.icon)}
                <div className="min-w-0">
                  <div className="truncate font-medium">{item.label}</div>
                  {item.subtitle && <div className="truncate text-[10px] text-zinc-500">{item.subtitle}</div>}
                </div>
              </div>
              <span className="ml-3 shrink-0 rounded bg-zinc-800/80 px-1.5 py-0.5 text-[10px] text-zinc-400">
                {item.group}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
