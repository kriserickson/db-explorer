import { useState } from 'react';
import { AlertTriangle, Check, FolderOpen, FolderPlus, Pencil, RefreshCw, Trash2, X } from 'lucide-react';
import { api } from '../api/client';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { confirmDialog } from '../store/useDialogStore';
import { isTauriRuntime, pickDirectory } from '../utils/nativeDialogs';

export function ProjectModal() {
  const {
    projects,
    activeProjectId,
    showProjectModal,
    engineError,
    bootstrap,
    setShowProjectModal,
    reloadProjects,
    selectProject,
    renameProject,
    removeProjectState,
    setStatusMessage,
  } = useWorkspaceStore();

  const [name, setName] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [seedSample, setSeedSample] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingBusy, setRenamingBusy] = useState(false);

  if (!showProjectModal) return null;

  const hasProjects = projects.length > 0;

  const handleRetryEngine = async () => {
    setRetrying(true);
    setError(null);
    try {
      await bootstrap();
      if (useWorkspaceStore.getState().projects.length > 0) {
        setShowProjectModal(false);
      }
    } finally {
      setRetrying(false);
    }
  };

  const handleBrowse = async () => {
    const dir = await pickDirectory('Select or Create Project Folder');
    if (dir) {
      setRootPath(dir);
      if (!name.trim()) {
        const parts = dir.split(/[\\/]/).filter(Boolean);
        setName(parts[parts.length - 1] ?? 'My Project');
      }
    }
  };

  const handleCreate = async () => {
    if (!name.trim() || !rootPath.trim()) {
      setError('Both project name and folder path are required.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await api.createProject(name.trim(), rootPath.trim(), seedSample);
      await reloadProjects();
      await selectProject(created.id);
      setStatusMessage(`Opened project "${created.name}"`);
      setName('');
      setRootPath('');
      setShowProjectModal(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStartRename = (projectId: string, currentName: string) => {
    setError(null);
    setRenamingId(projectId);
    setRenameDraft(currentName);
  };

  const handleCommitRename = async (projectId: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setError('Project name cannot be empty.');
      return;
    }
    setRenamingBusy(true);
    setError(null);
    try {
      await renameProject(projectId, trimmed);
      setRenamingId(null);
      setRenameDraft('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRenamingBusy(false);
    }
  };

  const handleRemove = async (projectId: string, projectName: string) => {
    const ok = await confirmDialog({
      title: 'Unregister Project',
      message: `Remove "${projectName}" from DB Explorer? Your .sql files on disk will NOT be deleted.`,
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!ok) return;
    setError(null);
    try {
      await api.deleteProject(projectId);
      removeProjectState(projectId);
      const remaining = await reloadProjects();
      if (activeProjectId === projectId && remaining.length > 0) {
        await selectProject(remaining[0].id);
      }
      setStatusMessage(`Unregistered project "${projectName}"`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg rounded-lg border border-zinc-700 bg-zinc-950 text-xs shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
            <FolderPlus className="h-4 w-4 text-sky-400" />
            {hasProjects ? 'Manage Projects' : 'New Project'}
          </div>
          <button
            onClick={() => setShowProjectModal(false)}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-4">
          {engineError && (
            <div className="flex items-start justify-between gap-3 rounded border border-amber-800/70 bg-amber-950/35 p-2.5 text-amber-200">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <div>
                  <div className="font-medium">Engine unreachable</div>
                  <div className="text-[11px] text-amber-300/90">{engineError}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleRetryEngine()}
                disabled={retrying}
                className="flex shrink-0 items-center gap-1 rounded border border-amber-700/70 bg-amber-900/50 px-2 py-1 text-[11px] text-amber-100 hover:bg-amber-800/60 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${retrying ? 'animate-spin' : ''}`} />
                {retrying ? 'Retrying…' : 'Retry'}
              </button>
            </div>
          )}

          {/* Existing Projects */}
          {hasProjects ? (
            <div>
              <div className="mb-1.5 text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">
                Registered Projects
              </div>
              <div className="max-h-40 space-y-1 overflow-y-auto">
                {projects.map((p) => {
                  const isRenaming = renamingId === p.id;
                  return (
                    <div
                      key={p.id}
                      className={`flex items-center justify-between gap-2 rounded border px-2.5 py-2 ${
                        p.id === activeProjectId
                          ? 'border-sky-500/50 bg-sky-500/10 text-zinc-100'
                          : 'border-zinc-800 bg-zinc-900/50 text-zinc-300'
                      }`}
                    >
                      {isRenaming ? (
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <input
                              autoFocus
                              value={renameDraft}
                              disabled={renamingBusy}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void handleCommitRename(p.id);
                                else if (e.key === 'Escape') {
                                  setRenamingId(null);
                                  setRenameDraft('');
                                }
                              }}
                              className="min-w-0 flex-1 rounded border border-sky-500 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 outline-none"
                              aria-label="New project name"
                            />
                            <button
                              type="button"
                              disabled={renamingBusy}
                              onClick={() => void handleCommitRename(p.id)}
                              className="rounded bg-sky-600 p-1 text-white hover:bg-sky-500 disabled:opacity-50"
                              title="Save project name"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={renamingBusy}
                              onClick={() => {
                                setRenamingId(null);
                                setRenameDraft('');
                              }}
                              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                              title="Cancel rename"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                          <div className="truncate text-[10px] text-zinc-500" title={p.rootPath}>{p.rootPath}</div>
                        </div>
                      ) : (
                        <>
                          <button
                            className="min-w-0 flex-1 text-left"
                            onClick={() => {
                              void selectProject(p.id);
                              setShowProjectModal(false);
                            }}
                          >
                            <div className="truncate font-medium">{p.name}</div>
                            <div className="truncate text-[10px] text-zinc-500">{p.rootPath}</div>
                          </button>
                          <div className="flex shrink-0 items-center gap-0.5">
                            <button
                              type="button"
                              onClick={() => handleStartRename(p.id, p.name)}
                              className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-sky-300"
                              title="Rename project"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRemove(p.id, p.name)}
                              className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-red-400"
                              title="Unregister project (keeps files on disk)"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <p className="text-zinc-400">
              Create a new project or open an existing local folder to store your SQL files and database connections.
            </p>
          )}

          {/* Create or Open Project Folder */}
          <div className={hasProjects ? 'border-t border-zinc-800 pt-3' : ''}>
            <div className="mb-2 text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">
              Create or Open Folder
            </div>
            <div className="space-y-2.5">
              <div>
                <label className="mb-1 block text-zinc-400">Project Name</label>
                <input
                  className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                  placeholder="Billing Platform"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>

              <div>
                <label className="mb-1 block text-zinc-400">Local Folder Path</label>
                <div className="flex gap-2">
                  <input
                    className="flex-1 rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                    placeholder="C:\Projects\sql\billing-platform"
                    value={rootPath}
                    onChange={(e) => setRootPath(e.target.value)}
                  />
                  {isTauriRuntime() && (
                    <button
                      onClick={() => void handleBrowse()}
                      className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-zinc-200 hover:bg-zinc-700"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      Browse…
                    </button>
                  )}
                </div>
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-zinc-300">
                <input type="checkbox" checked={seedSample} onChange={(e) => setSeedSample(e.target.checked)} />
                Seed with sample SQLite database &amp; example SQL files
              </label>
            </div>
          </div>

          {error && <div className="rounded border border-red-800/60 bg-red-950/30 p-2 text-red-300">{error}</div>}
        </div>

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-4 py-3">
          <button
            onClick={() => setShowProjectModal(false)}
            className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
          >
            Close
          </button>
          <button
            onClick={() => void handleCreate()}
            disabled={busy}
            className="rounded bg-sky-600 px-3.5 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            {busy ? 'Opening…' : 'Create / Open Project'}
          </button>
        </div>
      </div>
    </div>
  );
}
