import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Database,
  FileCode2,
  Folder,
  FolderOpen,
  FolderPlus,
  History,
  KeyRound,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Trash2,
} from 'lucide-react';
import { schemaCacheKey, useWorkspaceStore } from '../store/useWorkspaceStore';
import { confirmDialog, promptDialog } from '../store/useDialogStore';
import { buildPreviewTableSql } from '../utils/sqlFormatting';

interface SidebarProps {
  width: number;
}

export function Sidebar({ width }: SidebarProps) {
  const {
    projects,
    activeProjectId,
    tabs,
    activeTabId,
    databasesByConn,
    schemas,
    selectProject,
    openFile,
    openScratchTab,
    createFile,
    updateFileMeta,
    deleteFile,
    setActiveTabConnection,
    loadDatabases,
    refreshSchema,
    deleteConnection,
    openHistoryModal,
    openConnectionModal,
    setShowProjectModal,
    setShowSshModal,
    runActiveQuery,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;

  const [fileFilter, setFileFilter] = useState('');
  const [expandedConn, setExpandedConn] = useState<Record<string, boolean>>({});
  const [expandedDb, setExpandedDb] = useState<Record<string, boolean>>({});
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; fileId: string } | null>(null);

  const groupedFiles = useMemo(() => {
    const files = activeProject?.files ?? [];
    const q = fileFilter.trim().toLowerCase();
    const filtered = q
      ? files.filter((f) =>
          `${f.displayName} ${f.relativePath} ${f.folder ?? ''} ${f.tags.join(' ')}`.toLowerCase().includes(q)
        )
      : files;

    const groups = new Map<string, typeof filtered>();
    for (const f of filtered) {
      const key = f.folder?.trim() || '';
      const arr = groups.get(key) ?? [];
      arr.push(f);
      groups.set(key, arr);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [activeProject, fileFilter]);

  const handleNewFile = async () => {
    const res = await promptDialog({
      title: 'New Named SQL File',
      fields: [
        { key: 'name', label: 'Friendly Display Name', defaultValue: 'New Query', required: true },
        { key: 'folder', label: 'Folder (optional)', placeholder: 'e.g. reporting, migrations' },
        { key: 'tags', label: 'Tags (optional, comma-separated)', placeholder: 'e.g. billing, prod' },
      ],
      confirmLabel: 'Create File',
    });
    if (!res?.name.trim()) return;
    const tags = (res.tags ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    await createFile(res.name.trim(), res.folder?.trim() || null, tags);
  };

  const handleEditFileMeta = async (fileId: string) => {
    const file = activeProject?.files.find((f) => f.id === fileId);
    if (!file) return;
    const res = await promptDialog({
      title: 'Edit SQL File Details',
      fields: [
        { key: 'name', label: 'Friendly Display Name', defaultValue: file.displayName, required: true },
        { key: 'folder', label: 'Folder (leave blank for root)', defaultValue: file.folder ?? '' },
        { key: 'tags', label: 'Tags (comma-separated)', defaultValue: file.tags.join(', ') },
      ],
      confirmLabel: 'Save Changes',
    });
    if (!res) return;
    const tags = (res.tags ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    await updateFileMeta(file.id, {
      displayName: res.name.trim() || file.displayName,
      folder: (res.folder ?? '').trim(),
      tags,
    });
  };

  const handleDeleteFile = async (fileId: string) => {
    const file = activeProject?.files.find((f) => f.id === fileId);
    if (!file) return;
    const remove = await confirmDialog({
      title: 'Delete SQL File',
      message: `Remove "${file.displayName}" from this project?`,
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!remove) return;
    const deleteDisk = await confirmDialog({
      title: 'Delete File From Disk?',
      message: `Also permanently delete "${file.relativePath}" from disk?`,
      confirmLabel: 'Delete From Disk',
      cancelLabel: 'Keep File on Disk',
      destructive: true,
    });
    await deleteFile(fileId, deleteDisk);
  };

  return (
    <aside
      style={{ width }}
      className="flex h-full shrink-0 flex-col bg-zinc-900/90 text-xs select-none"
      onClick={() => contextMenu && setContextMenu(null)}
    >
      {/* Project Selector */}
      <div className="border-b border-zinc-800 p-2.5">
        <div className="mb-1.5 flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">
            <FolderOpen className="h-3.5 w-3.5 text-sky-400" />
            Project
          </span>
          <button
            onClick={() => setShowProjectModal(true)}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            title="Create or manage projects"
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </button>
        </div>
        <select
          className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-100 outline-none focus:border-sky-500"
          value={activeProjectId ?? ''}
          onChange={(e) => void selectProject(e.target.value)}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>

      {/* Named SQL Files */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-800/80 px-2.5 py-1.5">
          <span className="text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">SQL Files</span>
          <button
            onClick={() => void handleNewFile()}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            title="New named SQL file"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* File Filter */}
        <div className="border-b border-zinc-800/50 px-2.5 py-1.5">
          <div className="flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-950 px-2 py-1">
            <Search className="h-3 w-3 text-zinc-500" />
            <input
              className="w-full bg-transparent text-[11px] text-zinc-200 outline-none placeholder:text-zinc-600"
              placeholder="Filter files or tags…"
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
            />
          </div>
        </div>

        <div className="max-h-56 overflow-y-auto py-1">
          {groupedFiles.map(([folder, files]) => (
            <div key={folder || '__root__'}>
              {folder && (
                <div className="flex items-center gap-1.5 px-2.5 py-1 text-[10px] font-semibold tracking-wider text-zinc-500 uppercase">
                  <Folder className="h-3 w-3 text-zinc-500" />
                  {folder}
                </div>
              )}
              {files.map((file) => {
                const isSelected = activeTab?.fileId === file.id;
                return (
                  <div
                    key={file.id}
                    onClick={() => activeProject && void openFile(activeProject.id, file.id)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setContextMenu({ x: e.clientX, y: e.clientY, fileId: file.id });
                    }}
                    className={`group flex cursor-pointer items-center justify-between py-1.5 pr-2 ${
                      folder ? 'pl-5' : 'pl-2.5'
                    } ${isSelected ? 'bg-sky-500/15 text-sky-300' : 'text-zinc-300 hover:bg-zinc-800/70'}`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-400/80" />
                      <div className="min-w-0">
                        <div className="truncate font-medium">{file.displayName}</div>
                        <div className="flex items-center gap-1 truncate text-[10px] text-zinc-500">
                          <span className="truncate">{file.relativePath}</span>
                          {file.tags.slice(0, 2).map((tag) => (
                            <span key={tag} className="shrink-0 rounded bg-zinc-800 px-1 text-[9px] text-zinc-400">
                              #{tag}
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        openHistoryModal(file.id);
                      }}
                      className="rounded p-1 text-zinc-500 opacity-0 hover:bg-zinc-700 hover:text-zinc-100 group-hover:opacity-100"
                      title="View file history & diffs"
                    >
                      <History className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        {/* Connections & Multi-DB Schema Explorer */}
        <div className="flex items-center justify-between border-y border-zinc-800/80 px-2.5 py-1.5">
          <span className="text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">Connections</span>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setShowSshModal(true)}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-violet-300"
              title={`Manage SSH Tunnel Profiles (${activeProject?.sshProfiles.length ?? 0})`}
            >
              <KeyRound className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={() => openConnectionModal(null)}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              title="Add database connection"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto py-1">
          {activeProject?.connections.map((conn) => {
            const isActive = activeTab?.connectionId === conn.id;
            const isExpanded = expandedConn[conn.id] ?? isActive;
            const databases = databasesByConn[conn.id] ?? (conn.database ? [conn.database] : ['default']);
            const isMultiDb = conn.kind === 'SqlServer' || conn.kind === 'Postgres' || conn.kind === 'MySql';

            return (
              <div key={conn.id} className="mb-1">
                <div
                  className={`group flex cursor-pointer items-center justify-between px-2 py-1.5 ${
                    isActive ? 'bg-zinc-800/80 text-zinc-100' : 'text-zinc-300 hover:bg-zinc-800/50'
                  }`}
                  onClick={() => {
                    const nextExpanded = !isExpanded;
                    setExpandedConn((s) => ({ ...s, [conn.id]: nextExpanded }));
                    setActiveTabConnection(conn.id);
                    if (nextExpanded && !databasesByConn[conn.id]) {
                      void loadDatabases(conn.id);
                    }
                  }}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    {isExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                    )}
                    <Database className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    <span className="truncate font-medium">{conn.name}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <span className="mr-1 rounded bg-zinc-800 px-1 py-0.5 text-[9px] text-zinc-400">{conn.kind}</span>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        openConnectionModal(conn);
                      }}
                      className="rounded p-0.5 text-zinc-500 opacity-0 hover:bg-zinc-700 hover:text-zinc-100 group-hover:opacity-100"
                      title="Edit connection"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void loadDatabases(conn.id);
                        void refreshSchema(conn.id, true, activeTab?.database ?? conn.database ?? null);
                      }}
                      className="rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200"
                      title="Refresh databases & schema"
                    >
                      <RefreshCw className="h-3 w-3" />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void (async () => {
                          const ok = await confirmDialog({
                            title: 'Delete Connection',
                            message: `Delete connection "${conn.name}"?`,
                            confirmLabel: 'Delete',
                            destructive: true,
                          });
                          if (ok) await deleteConnection(conn.id);
                        })();
                      }}
                      className="rounded p-0.5 text-zinc-500 opacity-0 hover:bg-zinc-700 hover:text-red-400 group-hover:opacity-100"
                      title="Delete connection"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="pl-4 pr-2 pt-0.5">
                    {(isMultiDb ? databases : [conn.database ?? '']).map((dbName) => {
                      const dbKey = schemaCacheKey(conn.id, dbName || null);
                      const dbExpanded = isMultiDb ? (expandedDb[dbKey] ?? (activeTab?.database === dbName || dbName === conn.database)) : true;
                      const schema = schemas[dbKey] ?? (!isMultiDb ? schemas[schemaCacheKey(conn.id, null)] : undefined);

                      return (
                        <div key={dbKey}>
                          {isMultiDb && (
                            <div
                              className={`flex cursor-pointer items-center justify-between rounded px-1.5 py-1 ${
                                activeTab?.connectionId === conn.id && activeTab?.database === dbName
                                  ? 'bg-sky-500/15 text-sky-300'
                                  : 'text-zinc-300 hover:bg-zinc-800/60'
                              }`}
                              onClick={() => {
                                const next = !dbExpanded;
                                setExpandedDb((s) => ({ ...s, [dbKey]: next }));
                                setActiveTabConnection(conn.id, dbName);
                                if (next && !schema) {
                                  void refreshSchema(conn.id, false, dbName);
                                }
                              }}
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                {dbExpanded ? (
                                  <ChevronDown className="h-3 w-3 text-zinc-500" />
                                ) : (
                                  <ChevronRight className="h-3 w-3 text-zinc-500" />
                                )}
                                <Layers className="h-3 w-3 text-sky-400/80" />
                                <span className="truncate">{dbName}</span>
                              </span>
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void refreshSchema(conn.id, true, dbName);
                                }}
                                className="rounded p-0.5 text-zinc-500 hover:text-zinc-200"
                                title={`Refresh schema for ${dbName}`}
                              >
                                <RefreshCw className="h-2.5 w-2.5" />
                              </button>
                            </div>
                          )}

                          {dbExpanded && schema && (
                            <div className={isMultiDb ? 'pl-4' : 'pl-2'}>
                              {schema.objects.map((obj) => (
                                <div key={`${obj.schema}.${obj.name}`} className="mb-1">
                                  <div
                                    className="flex cursor-pointer items-center justify-between rounded px-1.5 py-1 text-zinc-300 hover:bg-zinc-800/60"
                                    onDoubleClick={() => {
                                      const sql = buildPreviewTableSql(conn.kind, obj.schema, obj.name);
                                      openScratchTab({
                                        title: obj.name,
                                        content: sql,
                                        connectionId: conn.id,
                                        database: dbName || null,
                                      });
                                      void runActiveQuery(sql, { connectionId: conn.id, database: dbName || null });
                                    }}
                                    title="Double-click to preview top 100 rows in a new tab"
                                  >
                                    <span className="flex items-center gap-1.5 truncate">
                                      <Table2 className="h-3 w-3 shrink-0 text-amber-400/80" />
                                      <span className="truncate">{obj.name}</span>
                                    </span>
                                    <span className="text-[10px] text-zinc-500">{obj.columns.length}</span>
                                  </div>
                                  <div className="pl-4 text-[10px] text-zinc-500">
                                    {obj.columns.slice(0, 6).map((c) => (
                                      <div key={c.name} className="flex items-center justify-between py-0.5">
                                        <span className="flex items-center gap-1 truncate">
                                          {c.isPrimaryKey && <KeyRound className="h-2.5 w-2.5 text-amber-400" />}
                                          <span className={c.isPrimaryKey ? 'text-zinc-300' : ''}>{c.name}</span>
                                        </span>
                                        <span className="ml-2 shrink-0 text-zinc-600">{c.dataType}</span>
                                      </div>
                                    ))}
                                    {obj.columns.length > 6 && (
                                      <div className="text-zinc-600">+{obj.columns.length - 6} more</div>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Right-click context menu for SQL files */}
      {contextMenu && (
        <div
          className="fixed z-50 w-48 rounded-md border border-zinc-700 bg-zinc-900 py-1 shadow-xl"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <button
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-sky-600 hover:text-white"
            onClick={() => {
              openHistoryModal(contextMenu.fileId);
              setContextMenu(null);
            }}
          >
            <History className="h-3.5 w-3.5" />
            History &amp; Diffs…
          </button>
          <button
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-zinc-200 hover:bg-sky-600 hover:text-white"
            onClick={() => {
              void handleEditFileMeta(contextMenu.fileId);
              setContextMenu(null);
            }}
          >
            <Pencil className="h-3.5 w-3.5" />
            Rename / Folder / Tags…
          </button>
          <div className="my-1 border-t border-zinc-800" />
          <button
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-red-400 hover:bg-red-600 hover:text-white"
            onClick={() => {
              void handleDeleteFile(contextMenu.fileId);
              setContextMenu(null);
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete File…
          </button>
        </div>
      )}
    </aside>
  );
}
