import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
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
  Lock,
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
import {
  formatCompactEnvironment,
  formatConnectionEndpoint,
  formatConnectionTooltip,
  formatShortKind,
} from '../utils/connectionDisplay';
import { getVisibleDatabases, isMultiDatabaseKind, isSystemDatabase } from '../utils/databaseVisibility';
import { DatabaseTreeMenu, type DatabaseMenuState, type DatabaseTreeTarget } from './DatabaseTreeMenu';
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
    revealedFileRequest,
    tablesCollapsedByDefault,
    selectProject,
    renameProject,
    openFile,
    openTableRows,
    promptNewSqlFile,
    updateFileMeta,
    deleteFile,
    setActiveTabConnection,
    loadDatabases,
    refreshSchema,
    updateConnectionVisibleDatabases,
    duplicateConnection,
    deleteConnection,
    openHistoryModal,
    openConnectionModal,
    setShowProjectModal,
    setShowSshModal,
    setSqlFilesViewMode,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;

  const [fileFilter, setFileFilter] = useState('');
  const [expandedConn, setExpandedConn] = useState<Record<string, boolean>>({});
  const [expandedDb, setExpandedDb] = useState<Record<string, boolean>>({});
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({ queries: true });
  const [dbPickerConnId, setDbPickerConnId] = useState<string | null>(null);

  const [databaseMenu, setDatabaseMenu] = useState<DatabaseMenuState | null>(null);
  const closeDatabaseMenu = useCallback(() => setDatabaseMenu(null), []);
  const menuEvents = (target: DatabaseTreeTarget) => ({
    tabIndex: 0,
    'aria-haspopup': 'menu' as const,
    onContextMenu: (event: React.MouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      setDatabaseMenu({ target, anchor: { x: event.clientX, y: event.clientY, element: event.currentTarget } });
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return;
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        setDatabaseMenu({ target, anchor: { x: rect.left, y: rect.bottom, element: event.currentTarget } });
      } else if (event.key === 'Enter' && target.object) {
        event.preventDefault();
        void openTableRows(target.connection, target.database, target.object.schema, target.object.name);
      }
    },
  });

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

  useEffect(() => {
    if (!revealedFileRequest) return;
    const { fileId } = revealedFileRequest;
    if (!activeProject?.files.some((file) => file.id === fileId)) return;
    if (!filteredFiles.some((file) => file.id === fileId)) {
      setFileFilter('');
      return;
    }
    if (sqlFilesViewMode === 'tree') {
      const ancestors: Record<string, boolean> = {};
      function expand(nodes: SqlTreeNode[]): boolean {
        return nodes.some((node) => {
          if (node.kind === 'file') return node.file.id === fileId;
          if (!expand(node.children)) return false;
          ancestors[node.path] = true;
          return true;
        });
      }
      expand(fileTree);
      if (Object.keys(ancestors).some((path) => expandedFolders[path] !== true)) {
        setExpandedFolders((prev) => ({ ...prev, ...ancestors }));
        return;
      }
    }
    const frame = requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`[data-sql-file-id="${CSS.escape(fileId)}"]`);
      row?.scrollIntoView({ block: 'nearest' });
      row?.animate([{ backgroundColor: 'rgb(14 165 233 / 50%)' }, { backgroundColor: 'transparent' }], 1500);
      useWorkspaceStore.setState({ revealedFileRequest: null });
    });
    return () => cancelAnimationFrame(frame);
  }, [revealedFileRequest, activeProject, filteredFiles, fileTree, sqlFilesViewMode, expandedFolders]);

  const handleRenameActiveProject = async () => {
    if (!activeProject) return;
    const res = await promptDialog({
      title: 'Edit Project',
      fields: [
        { key: 'name', label: 'Project Name', defaultValue: activeProject.name, required: true },
        { key: 'directory', label: 'Project Directory', defaultValue: activeProject.rootPath, readOnly: true, monospace: true },
      ],
      confirmLabel: 'Save',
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

  const renderFileActions = (fileId: string) => (
    <div className="flex shrink-0 items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          openHistoryModal(fileId);
        }}
        className="rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-100"
        title="View file history & diffs"
      >
        <History className="h-3 w-3" />
      </button>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          void handleEditFileMeta(fileId);
        }}
        className="rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-100"
        title="Rename / Folder / Tags"
      >
        <Pencil className="h-3 w-3" />
      </button>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          void handleDeleteFile(fileId);
        }}
        className="rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-red-400"
        title="Delete SQL file"
      >
        <Trash2 className="h-3 w-3" />
      </button>
    </div>
  );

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
          data-sql-file-id={file.id}
          style={{ paddingLeft: 20 + depth * 14 }}
          onClick={() => activeProject && void openFile(activeProject.id, file.id)}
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
          {renderFileActions(file.id)}
        </div>
      );
    });
  };

  return (
    <aside
      style={{ width }}
      className="flex h-full shrink-0 flex-col bg-zinc-900/90 text-xs select-none"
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
                title={`Edit "${activeProject.name}"`}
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
                      data-sql-file-id={file.id}
                      onClick={() => activeProject && void openFile(activeProject.id, file.id)}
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
                      {renderFileActions(file.id)}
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
            const envBadge = formatCompactEnvironment(conn.environment);
            const endpoint = formatConnectionEndpoint(conn);
            const sshProfile = conn.sshProfileId
              ? activeProject.sshProfiles.find((p) => p.id === conn.sshProfileId) ?? null
              : null;
            const connectionTooltip = formatConnectionTooltip(conn, sshProfile?.name);

            return (
              <div key={conn.id} className="mb-0.5">
                <div
                  {...menuEvents({
                    projectId: activeProject.id,
                    connection: conn,
                    database: isMultiDb ? null : conn.database || null,
                    isConnectionNode: true,
                  })}
                  aria-expanded={isExpanded}
                  title={connectionTooltip}
                  className={`group flex cursor-pointer flex-col gap-0.5 border-l-2 py-1.5 pl-1.5 pr-1.5 transition-colors ${
                    isActive
                      ? 'border-sky-500 bg-zinc-800/80 text-zinc-100'
                      : conn.environment === 'Production'
                        ? 'border-red-500/60 text-zinc-300 hover:bg-zinc-800/50'
                        : 'border-transparent text-zinc-300 hover:bg-zinc-800/50'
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
                  {/* Line 1: Full-width connection name + flush-right refresh */}
                  <div className="flex min-w-0 items-center gap-1.5">
                    {isExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                    )}
                    <Database
                      className={`h-3.5 w-3.5 shrink-0 ${
                        conn.environment === 'Production' ? 'text-red-400' : 'text-emerald-400'
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium leading-4">{conn.name}</span>
                    {isMultiDb && (hasDbFilter || isDbPickerOpen) && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          const nextOpen = !isDbPickerOpen;
                          setDbPickerConnId(nextOpen ? conn.id : null);
                          if (nextOpen && !databasesByConn[conn.id]) {
                            void loadDatabases(conn.id);
                          }
                        }}
                        className="shrink-0 rounded p-0.5 text-sky-400 hover:bg-zinc-700"
                        title={`Filtering visible databases (${conn.visibleDatabases?.length ?? 0} selected)`}
                      >
                        <Eye className="h-3 w-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void loadDatabases(conn.id);
                        void refreshSchema(conn.id, true, activeTab?.database ?? conn.database ?? null);
                      }}
                      className="shrink-0 rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200"
                      title="Refresh databases & schema"
                    >
                      <RefreshCw className="h-3 w-3" />
                    </button>
                  </div>

                  {/* Line 2: Compact connection details + hover action icons */}
                  <div className="relative flex min-w-0 items-center justify-between gap-1 pl-5 text-[10px] leading-3.5 text-zinc-500">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                      <span className="shrink-0 text-zinc-400">{formatShortKind(conn.kind)}</span>
                      {envBadge && (
                        <>
                          <span aria-hidden="true" className="shrink-0 text-zinc-600">·</span>
                          <span className={`shrink-0 font-semibold ${envBadge.toneClass}`} title={envBadge.fullLabel}>
                            {envBadge.label}
                          </span>
                        </>
                      )}
                      {conn.readOnly && (
                        <>
                          <span aria-hidden="true" className="shrink-0 text-zinc-600">·</span>
                          <span
                            className="inline-flex shrink-0 items-center gap-0.5 text-zinc-400"
                            title="Read-only connection"
                          >
                            <Lock aria-hidden="true" className="h-2.5 w-2.5" />
                            <span>RO</span>
                          </span>
                        </>
                      )}
                      {endpoint && (
                        <>
                          <span aria-hidden="true" className="shrink-0 text-zinc-600">·</span>
                          <span className="min-w-0 truncate font-mono text-[10px] text-zinc-500">{endpoint}</span>
                        </>
                      )}
                      {conn.sshProfileId && (
                        <>
                          <span aria-hidden="true" className="shrink-0 text-zinc-600">·</span>
                          <span className="shrink-0 text-violet-400" title={`SSH tunnel: ${sshProfile?.name ?? 'Configured'}`}>
                            SSH
                          </span>
                        </>
                      )}
                    </div>

                    <div
                      className={`absolute top-1/2 right-0 flex -translate-y-1/2 items-center gap-0.5 rounded pl-3 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 ${
                        isActive
                          ? 'bg-gradient-to-l from-zinc-800 via-zinc-800 to-transparent'
                          : 'bg-gradient-to-l from-zinc-900 via-zinc-900 to-transparent'
                      }`}
                    >
                      {isMultiDb && !(hasDbFilter || isDbPickerOpen) && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDbPickerConnId(conn.id);
                            if (!databasesByConn[conn.id]) {
                              void loadDatabases(conn.id);
                            }
                          }}
                          className="rounded p-0.5 text-zinc-400 hover:bg-zinc-700 hover:text-zinc-100"
                          title="Choose which databases to show"
                        >
                          <Eye className="h-3 w-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void duplicateConnection(conn.id);
                        }}
                        className="rounded p-0.5 text-zinc-400 hover:bg-zinc-700 hover:text-zinc-100"
                        title="Duplicate connection"
                      >
                        <Copy className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openConnectionModal(conn);
                        }}
                        className="rounded p-0.5 text-zinc-400 hover:bg-zinc-700 hover:text-zinc-100"
                        title="Edit connection"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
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
                        className="rounded p-0.5 text-zinc-400 hover:bg-zinc-700 hover:text-red-400"
                        title="Delete connection"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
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
                  <div className="pl-4 pr-0.5 pt-0.5">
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
                              {...menuEvents({ projectId: activeProject.id, connection: conn, database: dbName || null })}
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
                                      {...menuEvents({ projectId: activeProject.id, connection: conn, database: dbName || null, object: obj })}
                                      className="flex cursor-pointer items-center justify-between rounded px-1 py-1 text-zinc-300 hover:bg-zinc-800/60"
                                      onClick={() => setExpandedTables((prev) => ({
                                        ...prev,
                                        [tableKey]: !(prev[tableKey] ?? !tablesCollapsedByDefault),
                                      }))}
                                      onDoubleClick={() => void openTableRows(conn, dbName || null, obj.schema, obj.name)}
                                      title="Click to expand columns · Double-click to select rows · Right-click for actions"
                                    >
                                      <span className="flex min-w-0 items-center gap-1 truncate">
                                        {tableExpanded ? (
                                          <ChevronDown className="h-3 w-3 shrink-0 text-zinc-500" />
                                        ) : (
                                          <ChevronRight className="h-3 w-3 shrink-0 text-zinc-500" />
                                        )}
                                        <Table2 className="h-3 w-3 shrink-0 text-amber-400/80" />
                                        <span className="truncate">{conn.kind === 'SqlServer' || conn.kind === 'Postgres'
                                          ? `${obj.schema}.${obj.name}` : obj.name}</span>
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

      <DatabaseTreeMenu menu={databaseMenu} close={closeDatabaseMenu} />
    </aside>
  );
}
