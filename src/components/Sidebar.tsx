import { useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Database,
  FileCode2,
  FolderOpen,
  History,
  KeyRound,
  Plus,
  RefreshCw,
  Table2,
} from 'lucide-react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

export function Sidebar() {
  const {
    projects,
    activeProjectId,
    activeFile,
    activeConnectionId,
    schemas,
    selectProject,
    openFile,
    createFile,
    setActiveConnectionId,
    refreshSchema,
    openHistoryModal,
    setShowConnectionModal,
    runActiveQuery,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;
  const [expandedConn, setExpandedConn] = useState<Record<string, boolean>>({});
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; fileId: string } | null>(null);

  const handleNewFile = async () => {
    const name = window.prompt('Friendly name for new SQL file:', 'New Query');
    if (name && name.trim()) {
      await createFile(name.trim());
    }
  };

  return (
    <aside
      className="flex h-full w-72 shrink-0 flex-col border-r border-zinc-800 bg-zinc-900/90 text-xs select-none"
      onClick={() => contextMenu && setContextMenu(null)}
    >
      {/* Project Selector */}
      <div className="border-b border-zinc-800 p-3">
        <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">
          <FolderOpen className="h-3.5 w-3.5 text-sky-400" />
          Project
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
      <div className="flex flex-1 flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-800/80 px-3 py-2">
          <span className="text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">SQL Files</span>
          <button
            onClick={() => void handleNewFile()}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            title="New named SQL file"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="max-h-56 overflow-y-auto py-1">
          {activeProject?.files.map((file) => {
            const isSelected = activeFile?.id === file.id;
            return (
              <div
                key={file.id}
                onClick={() => activeProject && void openFile(activeProject.id, file.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setContextMenu({ x: e.clientX, y: e.clientY, fileId: file.id });
                }}
                className={`group flex cursor-pointer items-center justify-between px-3 py-1.5 ${
                  isSelected ? 'bg-sky-500/15 text-sky-300' : 'text-zinc-300 hover:bg-zinc-800/70'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-400/80" />
                  <div className="truncate">
                    <div className="truncate font-medium">{file.displayName}</div>
                    <div className="truncate text-[10px] text-zinc-500">{file.relativePath}</div>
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

        {/* Connections & Schema Explorer */}
        <div className="flex items-center justify-between border-y border-zinc-800/80 px-3 py-2">
          <span className="text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">Connections</span>
          <button
            onClick={() => setShowConnectionModal(true)}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            title="Add database connection"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto py-1">
          {activeProject?.connections.map((conn) => {
            const isActive = activeConnectionId === conn.id;
            const isExpanded = expandedConn[conn.id] ?? isActive;
            const schema = schemas[conn.id];

            return (
              <div key={conn.id} className="mb-1">
                <div
                  className={`flex cursor-pointer items-center justify-between px-2 py-1.5 ${
                    isActive ? 'bg-zinc-800/80 text-zinc-100' : 'text-zinc-300 hover:bg-zinc-800/50'
                  }`}
                  onClick={() => {
                    setActiveConnectionId(conn.id);
                    setExpandedConn((s) => ({ ...s, [conn.id]: !isExpanded }));
                  }}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    {isExpanded ? <ChevronDown className="h-3.5 w-3.5 text-zinc-500" /> : <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />}
                    <Database className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    <span className="truncate font-medium">{conn.name}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">{conn.kind}</span>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void refreshSchema(conn.id, true);
                      }}
                      className="rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200"
                      title="Refresh schema"
                    >
                      <RefreshCw className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                {isExpanded && schema && (
                  <div className="pl-6 pr-2 pt-0.5">
                    {schema.objects.map((obj) => (
                      <div key={`${obj.schema}.${obj.name}`} className="mb-1">
                        <div
                          className="flex cursor-pointer items-center justify-between rounded px-1.5 py-1 text-zinc-300 hover:bg-zinc-800/60"
                          onDoubleClick={() => {
                            setActiveConnectionId(conn.id);
                            void runActiveQuery(`SELECT * FROM ${obj.name} LIMIT 100;`);
                          }}
                          title="Double-click to preview top 100 rows"
                        >
                          <span className="flex items-center gap-1.5 truncate">
                            <Table2 className="h-3 w-3 text-amber-400/80" />
                            <span className="truncate">{obj.name}</span>
                          </span>
                          <span className="text-[10px] text-zinc-500">{obj.columns.length} cols</span>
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
      </div>

      {/* Right-click context menu for SQL files */}
      {contextMenu && (
        <div
          className="fixed z-50 w-44 rounded-md border border-zinc-700 bg-zinc-900 py-1 shadow-xl"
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
        </div>
      )}
    </aside>
  );
}
