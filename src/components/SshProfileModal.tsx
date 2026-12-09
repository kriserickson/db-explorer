import { useEffect, useState } from 'react';
import { FileKey2, KeyRound, Play, Plus, Trash2, X } from 'lucide-react';
import { api } from '../api/client';
import type { SshAuthType, SshProfile } from '../api/types';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { confirmDialog } from '../store/useDialogStore';
import { isTauriRuntime, pickFile } from '../utils/nativeDialogs';
import { FlatSelect } from './FlatSelect';

export function SshProfileModal() {
  const {
    projects,
    activeProjectId,
    showSshModal,
    editingSshProfileId,
    setShowSshModal,
    reloadProjects,
    deleteSshProfile,
    setStatusMessage,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const [editingId, setEditingId] = useState<string>('');
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('');
  const [authType, setAuthType] = useState<SshAuthType>('PrivateKey');
  const [privateKeyPath, setPrivateKeyPath] = useState('');
  const [secret, setSecret] = useState('');
  const [clearSecret, setClearSecret] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const editingProfile = activeProject?.sshProfiles.find((p) => p.id === editingId) ?? null;

  useEffect(() => {
    if (!showSshModal || !editingSshProfileId) return;
    const state = useWorkspaceStore.getState();
    const project = state.projects.find((p) => p.id === state.activeProjectId);
    const match = project?.sshProfiles.find((p) => p.id === editingSshProfileId);
    if (match) {
      setEditingId(match.id);
      setName(match.name);
      setHost(match.host);
      setPort(String(match.port));
      setUsername(match.username);
      setAuthType(match.authType);
      setPrivateKeyPath(match.privateKeyPath ?? '');
      setSecret('');
      setClearSecret(false);
      setFeedback(null);
    }
  }, [showSshModal, editingSshProfileId]);

  if (!showSshModal || !activeProject) return null;

  const resetForm = () => {
    setEditingId('');
    setName('');
    setHost('');
    setPort('22');
    setUsername('');
    setAuthType('PrivateKey');
    setPrivateKeyPath('');
    setSecret('');
    setClearSecret(false);
    setFeedback(null);
  };

  const loadForEdit = (p: SshProfile) => {
    setEditingId(p.id);
    setName(p.name);
    setHost(p.host);
    setPort(String(p.port));
    setUsername(p.username);
    setAuthType(p.authType);
    setPrivateKeyPath(p.privateKeyPath ?? '');
    setSecret('');
    setClearSecret(false);
    setFeedback(null);
  };

  const handlePickKey = async () => {
    const file = await pickFile('Select SSH Private Key');
    if (file) setPrivateKeyPath(file);
  };

  const handleSave = async () => {
    if (!name.trim() || !host.trim() || !username.trim()) {
      setFeedback('Profile name, host, and username are required.');
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const saved = await api.upsertSshProfile(
        activeProject.id,
        {
          id: editingId,
          name: name.trim(),
          host: host.trim(),
          port: Number(port) || 22,
          username: username.trim(),
          authType,
          privateKeyPath: authType === 'PrivateKey' ? privateKeyPath.trim() || null : null,
        },
        clearSecret ? undefined : secret || undefined,
        clearSecret
      );
      await reloadProjects();
      setStatusMessage(`Saved SSH profile "${saved.name}"`);
      resetForm();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async (profileId: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await api.testSshProfile(activeProject.id, profileId);
      setFeedback(res.success ? `✓ ${res.message} (${res.latencyMs} ms)` : `✗ ${res.message}`);
    } catch (err) {
      setFeedback(`✗ ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="flex w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 text-xs shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
            <KeyRound className="h-4 w-4 text-violet-400" />
            Reusable SSH Tunnel Profiles
          </div>
          <button
            onClick={() => setShowSshModal(false)}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-5 divide-x divide-zinc-800">
          {/* Saved Profiles */}
          <div className="col-span-2 flex flex-col p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">Profiles</span>
              <button
                onClick={resetForm}
                className="flex items-center gap-1 rounded bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-200 hover:bg-zinc-700"
              >
                <Plus className="h-3 w-3" /> New
              </button>
            </div>
            <div className="max-h-72 space-y-1.5 overflow-y-auto">
              {activeProject.sshProfiles.length === 0 && (
                <div className="py-4 text-center text-zinc-500">No SSH profiles yet.</div>
              )}
              {activeProject.sshProfiles.map((p) => (
                <div
                  key={p.id}
                  onClick={() => loadForEdit(p)}
                  className={`cursor-pointer rounded border p-2 ${
                    editingId === p.id
                      ? 'border-violet-500/60 bg-violet-500/10 text-zinc-100'
                      : 'border-zinc-800 bg-zinc-900/50 text-zinc-300 hover:bg-zinc-900'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="truncate font-medium">{p.name}</span>
                    <div className="flex items-center gap-1">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleTest(p.id);
                        }}
                        className="rounded p-1 text-emerald-400 hover:bg-zinc-800"
                        title="Test SSH connectivity"
                      >
                        <Play className="h-3 w-3" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          void (async () => {
                            const ok = await confirmDialog({
                              title: 'Delete SSH Profile',
                              message: `Delete SSH profile "${p.name}"?`,
                              confirmLabel: 'Delete',
                              destructive: true,
                            });
                            if (!ok) return;
                            setFeedback(null);
                            try {
                              await deleteSshProfile(p.id);
                              if (editingId === p.id) resetForm();
                            } catch (err) {
                              setFeedback(`✗ ${err instanceof Error ? err.message : String(err)}`);
                            }
                          })();
                        }}
                        className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-red-400"
                        title="Delete profile"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                  <div className="truncate text-[10px] text-zinc-500">
                    {p.username}@{p.host}:{p.port}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Profile Editor */}
          <div className="col-span-3 space-y-3 p-4">
            <div className="font-medium text-zinc-200">{editingId ? 'Edit SSH Profile' : 'New SSH Profile'}</div>

            <div>
              <label className="mb-1 block text-zinc-400">Profile Name</label>
              <input
                className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-violet-500"
                placeholder="Prod Bastion (us-east)"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2">
                <label className="mb-1 block text-zinc-400">SSH Host</label>
                <input
                  className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-violet-500"
                  placeholder="bastion.example.com"
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                />
              </div>
              <div>
                <label className="mb-1 block text-zinc-400">Port</label>
                <input
                  className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-violet-500"
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-zinc-400">Username</label>
                <input
                  className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-violet-500"
                  placeholder="ubuntu"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </div>
              <div>
                <label className="mb-1 block text-zinc-400">Auth Method</label>
                <FlatSelect
                  value={authType}
                  onChange={(v) => setAuthType(v as SshAuthType)}
                  buttonClassName="focus:border-violet-500"
                  options={[
                    { value: 'PrivateKey', label: 'Private Key' },
                    { value: 'Password', label: 'Password' },
                  ]}
                />
              </div>
            </div>

            {authType === 'PrivateKey' && (
              <div>
                <label className="mb-1 block text-zinc-400">Private Key Path</label>
                <div className="flex gap-2">
                  <input
                    className="flex-1 rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-violet-500"
                    placeholder="C:\Users\you\.ssh\id_ed25519"
                    value={privateKeyPath}
                    onChange={(e) => setPrivateKeyPath(e.target.value)}
                  />
                  {isTauriRuntime() && (
                    <button
                      onClick={() => void handlePickKey()}
                      className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-200 hover:bg-zinc-700"
                    >
                      <FileKey2 className="h-3.5 w-3.5" />
                      Browse
                    </button>
                  )}
                </div>
              </div>
            )}

            <div>
              <label className="mb-1 block text-zinc-400">
                {authType === 'PrivateKey' ? 'Key Passphrase (optional)' : 'SSH Password'}
                {editingProfile?.secretRef
                  ? clearSecret
                    ? ' — saved credential will be removed'
                    : ' — leave blank to keep saved'
                  : ''}
              </label>
              <input
                type="password"
                className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-violet-500"
                value={secret}
                onChange={(e) => {
                  setSecret(e.target.value);
                  if (e.target.value) setClearSecret(false);
                }}
              />
              {editingProfile?.secretRef && !secret && (
                <button
                  type="button"
                  onClick={() => setClearSecret((prev) => !prev)}
                  className="mt-1.5 flex items-center gap-1 text-[11px] text-red-400 hover:text-red-300"
                >
                  <Trash2 className="h-3 w-3" />
                  {clearSecret
                    ? 'Keep saved credential instead'
                    : authType === 'PrivateKey'
                      ? 'Remove saved passphrase'
                      : 'Remove saved password'}
                </button>
              )}
            </div>

            {feedback && (
              <div
                className={`rounded border p-2 ${
                  feedback.startsWith('✓')
                    ? 'border-emerald-800/60 bg-emerald-950/30 text-emerald-300'
                    : 'border-red-800/60 bg-red-950/30 text-red-300'
                }`}
              >
                {feedback}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                onClick={() => setShowSshModal(false)}
                className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
              >
                Done
              </button>
              <button
                onClick={() => void handleSave()}
                disabled={busy}
                className="rounded bg-violet-600 px-3.5 py-1.5 font-medium text-white hover:bg-violet-500 disabled:opacity-50"
              >
                {busy ? 'Saving…' : editingId ? 'Update Profile' : 'Save Profile'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
