import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Database,
  Eye,
  FileCode2,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  History,
  KeyRound,
  Layers,
  List,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Trash2,
} from 'lucide-react';
import type { SqlFileEntry } from '../api/types';
import { schemaCacheKey, useWorkspaceStore } from '../store/useWorkspaceStore';
import { confirmDialog, promptDialog } from '../store/useDialogStore';
import { getVisibleDatabases, isMultiDatabaseKind, isSystemDatabase } from '../utils/databaseVisibility';
import { buildPreviewTableSql } from '../utils/sqlFormatting';
import { FlatSelect } from './FlatSelect';

export interface SqlTreeFolderNode {
  kind: 'folder';
  name: string;
  path: string;
  children: SqlTreeNode[];
}

export interface SqlTreeFileNode {
  kind: 'file';
  name: string;
  path: string;
  file: SqlFileEntry;
}

export type SqlTreeNode = SqlTreeFolderNode | SqlTreeFileNode;

export function buildSqlFileTree(files: SqlFileEntry[]): SqlTreeNode[] {
  const root: SqlTreeFolderNode = { kind: 'folder', name: '', path: '', children: [] };

  const getOrCreateFolder = (parent: SqlTreeFolderNode, segment: string): SqlTreeFolderNode => {
    let existing = parent.children.find(
      (c): c is SqlTreeFolderNode => c.kind === 'folder' && c.name.toLowerCase() === segment.toLowerCase()
    );
    if (!existing) {
      existing = {
        kind: 'folder',
        name: segment,
        path: parent.path ? `${parent.path}/${segment}` : segment,
        children: [],
      };
      parent.children.push(existing);
    }
    return existing;
  };

  for (const file of files) {
    const normalizedRel = file.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = normalizedRel.split('/').filter(Boolean);
    const fileName = parts.pop() || `${file.displayName}.sql`;

    let folderSegments = parts;
    if (file.folder?.trim()) {
      const customFolderSegments = file.folder
        .replace(/\\/g, '/')
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);
      const relFolderLower = parts.join('/').toLowerCase();
      const customLower = customFolderSegments.join('/').toLowerCase();
      if (!relFolderLower.endsWith(customLower)) {
        folderSegments = ['queries', ...customFolderSegments];
      }
    }

    let current = root;
    for (const seg of folderSegments) {
      current = getOrCreateFolder(current, seg);
    }
    current.children.push({
      kind: 'file',
      name: fileName,
      path: current.path ? `${current.path}/${fileName}` : fileName,
      file,
    });
  }

  const sortTree = (nodes: SqlTreeNode[]): SqlTreeNode[] => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
    for (const n of nodes) {
      if (n.kind === 'folder') sortTree(n.children);
    }
    return nodes;
  };

  return sortTree(root.children);
}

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
    sqlFilesViewMode,
    tablesCollapsedByDefault,
    selectProject,
    renameProject,
    openFile,
    openScratchTab,
    promptNewSqlFile,
    updateFileMeta,
    deleteFile,
    setActiveTabConnection,
    loadDatabases,
    refreshSchema,
    updateConnectionVisibleDatabases,
    deleteConnection,
    openHistoryModal,
    openConnectionModal,
    setShowProjectModal,
    setShowSshModal,
    setSqlFilesViewMode,
    runActiveQuery,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;

  const [fileFilter, setFileFilter] = useState('');
  const [expandedConn, setExpandedConn] = useState<Record<string, boolean>>({});
  const [expandedDb, setExpandedDb] = useState<Record<string, boolean>>({});
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({ queries: true });
  const [dbPickerConnId, setDbPickerConnId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; fileId: string } | null>(null);

  const filteredFiles = useMemo(() => {
    const files = activeProject?.files ?? [];
    const q = fileFilter.trim().toLowerCase();
    return q
      ? files.filter((f) =>
          `${f.displayName} ${f.relativePath} ${f.folder ?? ''} ${f.tags.join(' ')}`.toLowerCase().includes(q)
        )
      : files;
  }, [activeProject, fileFilter]);

  const groupedFiles = useMemo(() => {
    const groups = new Map<string, SqlFileEntry[]>();
    for (const f of filteredFiles) {
      const key = f.folder?.trim() || '';
      const arr = groups.get(key) ?? [];
      arr.push(f);
      groups.set(key, arr);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b));
  }, [filteredFiles]);

  const fileTree = useMemo(() => buildSqlFileTree(filteredFiles), [filteredFiles]);

  // Collect all currently visible table keys so Expand All / Collapse All works cleanly
  const allVisibleTableKeys = useMemo(() => {
    const keys: string[] = [];
    for (const conn of activeProject?.connections ?? []) {
      const isActive = activeTab?.connectionId === conn.id;
      const isExpanded = expandedConn[conn.id] ?? isActive;
      if (!isExpanded) continue;
      const isMultiDb = isMultiDatabaseKind(conn.kind);
      const databases = isMultiDb
        ? getVisibleDatabases(conn, databasesByConn[conn.id])
        : [conn.database ?? ''];
      for (const dbName of databases) {
        const dbKey = schemaCacheKey(conn.id, dbName || null);
        const schema = schemas[dbKey] ?? (!isMultiDb ? schemas[schemaCacheKey(conn.id, null)] : undefined);
        if (!schema) continue;
        for (const obj of schema.objects) {
          keys.push(`${dbKey}::${obj.schema}.${obj.name}`);
        }
      }
    }
    return keys;
  }, [activeProject, activeTab, expandedConn, databasesByConn, schemas]);

  const setAllTablesExpanded = (expanded: boolean) => {
    setExpandedTables((prev) => {
      const next = { ...prev };
      for (const k of allVisibleTableKeys) {
        next[k] = expanded;
      }
      return next;
    });
  };

  const handleRenameActiveProject = async () => {
    if (!activeProject) return;
    const res = await promptDialog({
      title: 'Rename Project',
      fields: [{ key: 'name', label: 'Project Name', defaultValue: activeProject.name, required: true }],
      confirmLabel: 'Rename',
    });
    if (!res?.name.trim()) return;
    await renameProject(activeProject.id, res.name.trim());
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

  const renderTreeNodes = (nodes: SqlTreeNode[], depth = 0): React.ReactNode => {
    const forceExpand = fileFilter.trim().length > 0;
    return nodes.map((node) => {
      if (node.kind === 'folder') {
        const isOpen = forceExpand || (expandedFolders[node.path] ?? depth === 0);
        return (
          <div key={`dir:${node.path}`}>
            <div
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => setExpandedFolders((prev) => ({ ...prev, [node.path]: !isOpen }))}
              className="flex cursor-pointer items-center gap-1.5 py-1 pr-2 text-zinc-300 hover:bg-zinc-800/60"
            >
              {isOpen ? (
                <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
              )}
              {isOpen ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/70" />
              )}
              <span className="truncate font-medium text-zinc-300">{node.name}</span>
            </div>
            {isOpen && <div>{renderTreeNodes(node.children, depth + 1)}</div>}
          </div>
        );
      }

      const { file } = node;
      const isSelected = activeTab?.fileId === file.id;
      return (
        <div
          key={`file:${file.id}`}
          style={{ paddingLeft: 20 + depth * 14 }}
          onClick={() => activeProject && void openFile(activeProject.id, file.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            setContextMenu({ x: e.clientX, y: e.clientY, fileId: file.id });
          }}
          title={`${file.displayName} (${file.relativePath})`}
          className={`group flex cursor-pointer items-center justify-between py-1 pr-2 ${
            isSelected ? 'bg-sky-500/15 text-sky-300' : 'text-zinc-300 hover:bg-zinc-800/70'
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-400/80" />
            <span className="truncate">{node.name}</span>
            {file.displayName.toLowerCase() !== node.name.replace(/\.sql$/i, '').toLowerCase() && (
              <span className="truncate text-[10px] text-zinc-500">· {file.displayName}</span>
            )}
          </div>
          <button
            onClick={(e) => {
              e.stopPropagation();
              openHistoryModal(file.id);
            }}
            className="rounded p-0.5 text-zinc-500 opacity-0 hover:bg-zinc-700 hover:text-zinc-100 group-hover:opacity-100"
            title="View file history & diffs"
          >
            <History className="h-3 w-3" />
          </button>
        </div>
      );
    });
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
          <div className="flex items-center gap-0.5">
            {activeProject && (
              <button
                type="button"
                onClick={() => void handleRenameActiveProject()}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                title={`Rename "${activeProject.name}"`}
              >
                <Pencil className="h-3 w-3" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowProjectModal(true)}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              title="Create or manage projects"
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        <FlatSelect
          value={activeProjectId ?? ''}
          onChange={(id) => void selectProject(id)}
          buttonClassName="bg-zinc-950"
          options={projects.map((p) => ({ value: p.id, label: p.name }))}
          ariaLabel="Active project"
        />
      </div>

      {/* Named SQL Files */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-800/80 px-2.5 py-1.5">
          <span className="text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">SQL Files</span>
          <div className="flex items-center gap-0.5">
            <div className="mr-1 flex items-center rounded border border-zinc-800 bg-zinc-950 p-0.5">
              <button
                type="button"
                onClick={() => setSqlFilesViewMode('list')}
                className={`rounded p-0.5 transition-colors ${
                  sqlFilesViewMode === 'list'
                    ? 'bg-zinc-800 text-sky-400'
                    : 'text-zinc-500 hover:text-zinc-200'
                }`}
                title="Detailed list view"
              >
                <List className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => setSqlFilesViewMode('tree')}
                className={`rounded p-0.5 transition-colors ${
                  sqlFilesViewMode === 'tree'
                    ? 'bg-zinc-800 text-sky-400'
                    : 'text-zinc-500 hover:text-zinc-200'
                }`}
                title="Explorer tree view"
              >
                <FolderTree className="h-3 w-3" />
              </button>
            </div>
            <button
              type="button"
              onClick={() => void promptNewSqlFile()}
              disabled={!activeProject}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-zinc-400"
              title={activeProject ? 'New named SQL file (Ctrl+N)' : 'Create or select a project first'}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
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
          {sqlFilesViewMode === 'tree' ? (
            fileTree.length > 0 ? (
              renderTreeNodes(fileTree)
            ) : (
              <div className="px-3 py-2 text-[11px] text-zinc-500">No SQL files match.</div>
            )
          ) : (
            groupedFiles.map(([folder, files]) => (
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
            ))
          )}
        </div>

        {/* Connections & Multi-DB Schema Explorer */}
        <div className="flex items-center justify-between border-y border-zinc-800/80 px-2.5 py-1.5">
          <span className="text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">Connections</span>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => setAllTablesExpanded(true)}
              disabled={allVisibleTableKeys.length === 0}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
              title="Expand all tables"
            >
              <ChevronsUpDown className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setAllTablesExpanded(false)}
              disabled={allVisibleTableKeys.length === 0}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
              title="Collapse all tables"
            >
              <ChevronsDownUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setShowSshModal(true)}
              disabled={!activeProject}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-violet-300 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-zinc-400"
              title={
                activeProject
                  ? `Manage SSH Tunnel Profiles (${activeProject.sshProfiles.length})`
                  : 'Create or select a project first'
              }
            >
              <KeyRound className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => openConnectionModal(null)}
              disabled={!activeProject}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-zinc-400"
              title={activeProject ? 'Add database connection' : 'Create or select a project first'}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto py-1">
          {activeProject?.connections.map((conn) => {
            const isActive = activeTab?.connectionId === conn.id;
            const isExpanded = expandedConn[conn.id] ?? isActive;
            const isMultiDb = isMultiDatabaseKind(conn.kind);
            const allDatabases = databasesByConn[conn.id] ?? (conn.database ? [conn.database] : []);
            const databases = isMultiDb
              ? getVisibleDatabases(conn, databasesByConn[conn.id])
              : [conn.database ?? ''];
            const hasDbFilter = isMultiDb && conn.visibleDatabases !== null && conn.visibleDatabases !== undefined;
            const isDbPickerOpen = dbPickerConnId === conn.id;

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
                    {isMultiDb && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          const nextOpen = !isDbPickerOpen;
                          setDbPickerConnId(nextOpen ? conn.id : null);
                          if (nextOpen && !databasesByConn[conn.id]) {
                            void loadDatabases(conn.id);
                          }
                        }}
                        className={`rounded p-0.5 hover:bg-zinc-700 ${
                          hasDbFilter || isDbPickerOpen
                            ? 'text-sky-400 opacity-100'
                            : 'text-zinc-500 opacity-0 hover:text-zinc-100 group-hover:opacity-100'
                        }`}
                        title={
                          hasDbFilter
                            ? `Filtering visible databases (${conn.visibleDatabases?.length ?? 0} selected)`
                            : 'Choose which databases to show'
                        }
                      >
                        <Eye className="h-3 w-3" />
                      </button>
                    )}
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

                {/* Inline Quick Visible Databases Selector */}
                {isMultiDb && isDbPickerOpen && (
                  <div
                    className="mx-2 my-1 rounded border border-zinc-700 bg-zinc-950 p-2 text-[11px] shadow-lg"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="font-medium text-zinc-200">Visible Databases</span>
                      <button
                        type="button"
                        onClick={() => setDbPickerConnId(null)}
                        className="text-[10px] text-zinc-400 hover:text-zinc-100"
                      >
                        Done
                      </button>
                    </div>
                    <div className="mb-1.5 flex items-center justify-between gap-1">
                      <label className="flex cursor-pointer items-center gap-1.5 text-zinc-300">
                        <input
                          type="checkbox"
                          checked={!hasDbFilter}
                          onChange={(e) => {
                            if (e.target.checked) {
                              void updateConnectionVisibleDatabases(conn.id, null);
                            } else {
                              void updateConnectionVisibleDatabases(conn.id, [...allDatabases]);
                            }
                          }}
                          className="accent-sky-500"
                        />
                        <span>Show all</span>
                      </label>
                      {allDatabases.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            void updateConnectionVisibleDatabases(
                              conn.id,
                              allDatabases.filter((d) => !isSystemDatabase(conn.kind, d))
                            )
                          }
                          className="rounded border border-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                        >
                          Hide system
                        </button>
                      )}
                    </div>
                    <div className="max-h-36 space-y-0.5 overflow-y-auto border-t border-zinc-800 pt-1">
                      {allDatabases.length === 0 ? (
                        <div className="py-1 text-[10px] text-zinc-500">Loading databases…</div>
                      ) : (
                        allDatabases.map((dbName) => {
                          const isChecked =
                            !hasDbFilter ||
                            (conn.visibleDatabases ?? []).some((d) => d.toLowerCase() === dbName.toLowerCase());
                          const isSys = isSystemDatabase(conn.kind, dbName);
                          return (
                            <label
                              key={dbName}
                              className="flex cursor-pointer items-center justify-between rounded px-1 py-0.5 hover:bg-zinc-900"
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={() => {
                                    const current = hasDbFilter ? (conn.visibleDatabases ?? []) : [...allDatabases];
                                    const next = isChecked
                                      ? current.filter((d) => d.toLowerCase() !== dbName.toLowerCase())
                                      : [...current, dbName];
                                    void updateConnectionVisibleDatabases(conn.id, next);
                                  }}
                                  className="accent-sky-500"
                                />
                                <span className="truncate font-mono text-[11px] text-zinc-200">{dbName}</span>
                              </span>
                              {isSys && (
                                <span className="ml-1 shrink-0 rounded bg-zinc-800 px-1 text-[9px] text-zinc-500">
                                  sys
                                </span>
                              )}
                            </label>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}

                {isExpanded && (
                  <div className="pl-4 pr-2 pt-0.5">
                    {(isMultiDb ? databases : [conn.database ?? '']).map((dbName) => {
                      const dbKey = schemaCacheKey(conn.id, dbName || null);
                      const dbExpanded = isMultiDb
                        ? (expandedDb[dbKey] ?? (activeTab?.database === dbName || dbName === conn.database))
                        : true;
                      const schema = schemas[dbKey] ?? (!isMultiDb ? schemas[schemaCacheKey(conn.id, null)] : undefined);
                      const isSysDb = isMultiDb && isSystemDatabase(conn.kind, dbName);

                      return (
                        <div key={dbKey}>
                          {isMultiDb && (
                            <div
                              className={`flex cursor-pointer items-center justify-between rounded px-1.5 py-1 ${
                                activeTab?.connectionId === conn.id && activeTab?.database === dbName
                                  ? 'bg-sky-500/15 text-sky-300'
                                  : isSysDb
                                    ? 'text-zinc-400 hover:bg-zinc-800/60'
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
                                  <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
                                ) : (
                                  <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
                                )}
                                <Layers className={`h-3 w-3 shrink-0 ${isSysDb ? 'text-zinc-500' : 'text-sky-400/80'}`} />
                                <span className="truncate">{dbName}</span>
                                {isSysDb && (
                                  <span className="shrink-0 rounded bg-zinc-800/90 px-1 text-[9px] text-zinc-500">
                                    sys
                                  </span>
                                )}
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
                              {schema.objects.map((obj) => {
                                const tableKey = `${dbKey}::${obj.schema}.${obj.name}`;
                                const tableExpanded = expandedTables[tableKey] ?? !tablesCollapsedByDefault;

                                return (
                                  <div key={`${obj.schema}.${obj.name}`} className="mb-0.5">
                                    <div
                                      className="flex cursor-pointer items-center justify-between rounded px-1 py-1 text-zinc-300 hover:bg-zinc-800/60"
                                      onClick={() =>
                                        setExpandedTables((prev) => ({
                                          ...prev,
                                          [tableKey]: !tableExpanded,
                                        }))
                                      }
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
                                      title="Click to expand/collapse columns · Double-click to preview table rows"
                                    >
                                      <span className="flex min-w-0 items-center gap-1 truncate">
                                        {tableExpanded ? (
                                          <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
                                        ) : (
                                          <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
                                        )}
                                        <Table2 className="h-3 w-3 shrink-0 text-amber-400/80" />
                                        <span className="truncate">{obj.name}</span>
                                      </span>
                                      <span className="ml-2 shrink-0 text-[10px] text-zinc-500">{obj.columns.length}</span>
                                    </div>
                                    {tableExpanded && (
                                      <div className="pl-6 text-[10px] text-zinc-500">
                                        {obj.columns.map((c) => (
                                          <div key={c.name} className="flex items-center justify-between py-0.5">
                                            <span className="flex min-w-0 items-center gap-1 truncate">
                                              {c.isPrimaryKey && <KeyRound className="h-2.5 w-2.5 shrink-0 text-amber-400" />}
                                              <span className={`truncate ${c.isPrimaryKey ? 'text-zinc-300' : ''}`}>{c.name}</span>
                                            </span>
                                            <span className="ml-2 shrink-0 text-zinc-600">{c.dataType}</span>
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
