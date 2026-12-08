import { useEffect, useState } from 'react';
import { CheckCircle2, Database, FolderOpen, KeyRound, Lock, PlugZap, X } from 'lucide-react';
import { api } from '../api/client';
import type { ConnectionConfig, DatabaseKind, SqlServerAuthMode } from '../api/types';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { isTauriRuntime, pickFile } from '../utils/nativeDialogs';
import { FlatSelect } from './FlatSelect';

export function ConnectionModal() {
  const {
    projects,
    activeProjectId,
    showConnectionModal,
    editingConnection,
    closeConnectionModal,
    reloadProjects,
    loadDatabases,
    refreshSchema,
    setShowSshModal,
    setStatusMessage,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const [name, setName] = useState('New Connection');
  const [kind, setKind] = useState<DatabaseKind>('SqlServer');
  const [host, setHost] = useState('(localdb)\\MSSQLLocalDB');
  const [port, setPort] = useState('');
  const [database, setDatabase] = useState('master');
  const [filePath, setFilePath] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [sqlServerAuthMode, setSqlServerAuthMode] = useState<SqlServerAuthMode>('WindowsIntegrated');
  const [sshProfileId, setSshProfileId] = useState<string>('');
  const [encrypt, setEncrypt] = useState(true);
  const [trustServerCertificate, setTrustServerCertificate] = useState(true);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!showConnectionModal) return;
    setFeedback(null);
    setPassword('');

    if (editingConnection) {
      setName(editingConnection.name);
      setKind(editingConnection.kind);
      setHost(editingConnection.host ?? '');
      setPort(editingConnection.port ? String(editingConnection.port) : '');
      setDatabase(editingConnection.database ?? '');
      setFilePath(editingConnection.filePath ?? '');
      setUsername(editingConnection.username ?? '');
      setSqlServerAuthMode(editingConnection.sqlServerAuthMode ?? 'SqlLogin');
      setSshProfileId(editingConnection.sshProfileId ?? '');
      setEncrypt(editingConnection.encrypt ?? true);
      setTrustServerCertificate(editingConnection.trustServerCertificate ?? true);
    } else {
      setName('LocalDB (SQL Server)');
      setKind('SqlServer');
      setHost('(localdb)\\MSSQLLocalDB');
      setPort('');
      setDatabase('master');
      setFilePath('');
      setUsername('');
      setSqlServerAuthMode('WindowsIntegrated');
      setSshProfileId('');
      setEncrypt(true);
      setTrustServerCertificate(true);
    }
  }, [showConnectionModal, editingConnection]);

  if (!showConnectionModal || !activeProject) return null;

  const handleKindChange = (next: DatabaseKind) => {
    setKind(next);
    if (editingConnection) return;
    if (next === 'SqlServer') {
      setName('LocalDB (SQL Server)');
      setHost('(localdb)\\MSSQLLocalDB');
      setPort('');
      setDatabase('master');
      setSqlServerAuthMode('WindowsIntegrated');
    } else if (next === 'Postgres') {
      setName('Local PostgreSQL');
      setHost('localhost');
      setPort('5432');
      setDatabase('postgres');
      setUsername('postgres');
    } else if (next === 'MySql') {
      setName('Local MySQL');
      setHost('localhost');
      setPort('3306');
      setDatabase('');
      setUsername('root');
    } else if (next === 'Firebird') {
      setName('Firebird 2.x');
      setHost('localhost');
      setPort('3050');
      setFilePath('C:\\data\\app.fdb');
      setUsername('SYSDBA');
    } else {
      setName('Local SQLite');
      setFilePath('');
    }
  };

  const handleBrowseDbFile = async () => {
    const filters =
      kind === 'Firebird'
        ? [{ name: 'Firebird Database', extensions: ['fdb', 'gdb'] }]
        : [{ name: 'SQLite Database', extensions: ['sqlite', 'sqlite3', 'db'] }];
    const picked = await pickFile(`Select ${kind} Database File`, filters);
    if (picked) setFilePath(picked);
  };

  const buildConfig = (): ConnectionConfig => ({
    id: editingConnection?.id ?? '',
    name: name.trim() || `${kind} Connection`,
    kind,
    host: kind === 'Sqlite' ? null : host.trim() || null,
    port: port ? Number(port) : null,
    database: kind === 'Sqlite' || kind === 'Firebird' ? null : database.trim() || null,
    filePath: kind === 'Sqlite' || kind === 'Firebird' ? filePath.trim() || null : null,
    username: kind === 'Sqlite' ? null : username.trim() || null,
    secretRef: editingConnection?.secretRef ?? null,
    sqlServerAuthMode,
    encrypt,
    trustServerCertificate,
    sshProfileId: kind === 'Sqlite' ? null : sshProfileId || null,
  });

  const handleTest = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const test = await api.testConnectionConfig(activeProject.id, buildConfig(), password || undefined);
      if (test.success) {
        setFeedback({
          kind: 'success',
          text: `Connection succeeded (${test.latencyMs} ms${test.serverVersion ? ` · ${test.serverVersion}` : ''})`,
        });
      } else {
        setFeedback({ kind: 'error', text: `Connection test failed: ${test.message}` });
      }
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await api.upsertConnection(activeProject.id, buildConfig(), password || undefined);
      await reloadProjects();
      setStatusMessage(`Saved connection "${saved.name}"`);
      void loadDatabases(saved.id);
      void refreshSchema(saved.id, true, saved.database ?? null);
      closeConnectionModal();
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg rounded-lg border border-zinc-700 bg-zinc-950 text-xs shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-medium text-zinc-100">
            <Database className="h-4 w-4 text-emerald-400" />
            {editingConnection ? `Edit Connection: ${editingConnection.name}` : 'Add Database Connection'}
          </div>
          <button
            onClick={closeConnectionModal}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-zinc-400">Connection Name</label>
              <input
                className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div>
              <label className="mb-1 block text-zinc-400">Database Engine</label>
              <FlatSelect
                value={kind}
                onChange={(v) => handleKindChange(v as DatabaseKind)}
                options={[
                  { value: 'SqlServer', label: 'SQL Server / LocalDB / Azure SQL' },
                  { value: 'Postgres', label: 'PostgreSQL' },
                  { value: 'MySql', label: 'MySQL / MariaDB' },
                  { value: 'Firebird', label: 'Firebird (2.x–5.x)' },
                  { value: 'Sqlite', label: 'SQLite' },
                ]}
              />
            </div>
          </div>

          {kind === 'Sqlite' ? (
            <div>
              <label className="mb-1 block text-zinc-400">SQLite File Path</label>
              <div className="flex gap-2">
                <input
                  className="flex-1 rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                  placeholder="C:\data\app.sqlite"
                  value={filePath}
                  onChange={(e) => setFilePath(e.target.value)}
                />
                {isTauriRuntime() && (
                  <button
                    onClick={() => void handleBrowseDbFile()}
                    className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    Browse
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="mb-1 block text-zinc-400">Host / Server Instance</label>
                  <input
                    className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-zinc-400">Port (optional)</label>
                  <input
                    className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-zinc-400">
                  {kind === 'Firebird' ? 'Firebird .fdb File Path (on server)' : 'Default Database Name'}
                </label>
                <div className="flex gap-2">
                  <input
                    className="flex-1 rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                    value={kind === 'Firebird' ? filePath : database}
                    onChange={(e) => (kind === 'Firebird' ? setFilePath(e.target.value) : setDatabase(e.target.value))}
                  />
                  {kind === 'Firebird' && isTauriRuntime() && (
                    <button
                      onClick={() => void handleBrowseDbFile()}
                      className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-200 hover:bg-zinc-700"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      Browse
                    </button>
                  )}
                </div>
              </div>

              {kind === 'SqlServer' && (
                <div>
                  <label className="mb-1 block text-zinc-400">SQL Server Authentication</label>
                  <FlatSelect
                    value={sqlServerAuthMode}
                    onChange={(v) => setSqlServerAuthMode(v as SqlServerAuthMode)}
                    options={[
                      { value: 'WindowsIntegrated', label: 'Windows Integrated Auth / LocalDB' },
                      { value: 'SqlLogin', label: 'SQL Server Login' },
                      { value: 'AzureActiveDirectoryInteractive', label: 'Azure Entra ID (Interactive MFA)' },
                      { value: 'AzureActiveDirectoryDefault', label: 'Azure Entra ID (Default Credential)' },
                    ]}
                  />
                </div>
              )}

              {(kind !== 'SqlServer' ||
                sqlServerAuthMode === 'SqlLogin' ||
                sqlServerAuthMode === 'AzureActiveDirectoryInteractive') && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block text-zinc-400">Username</label>
                    <input
                      className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </div>
                  {sqlServerAuthMode !== 'AzureActiveDirectoryInteractive' && (
                    <div>
                      <label className="mb-1 block text-zinc-400">
                        Password{editingConnection?.secretRef ? ' (leave blank to keep)' : ''}
                      </label>
                      <input
                        type="password"
                        className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                      />
                    </div>
                  )}
                </div>
              )}

              {/* TLS & Reusable SSH Profile */}
              <div className="flex items-center gap-4 text-zinc-300">
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input type="checkbox" checked={encrypt} onChange={(e) => setEncrypt(e.target.checked)} />
                  Encrypt (TLS)
                </label>
                {kind === 'SqlServer' && (
                  <label className="flex cursor-pointer items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={trustServerCertificate}
                      onChange={(e) => setTrustServerCertificate(e.target.checked)}
                    />
                    Trust Server Certificate
                  </label>
                )}
              </div>

              <div className="rounded border border-zinc-800 bg-zinc-900/50 p-3">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-zinc-200">
                    <Lock className="h-3.5 w-3.5 text-violet-400" />
                    SSH Tunnel Profile (optional)
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowSshModal(true)}
                    className="flex items-center gap-1 text-[11px] text-violet-400 hover:text-violet-300"
                  >
                    <KeyRound className="h-3 w-3" />
                    Manage Profiles…
                  </button>
                </div>
                <FlatSelect
                  value={sshProfileId}
                  onChange={setSshProfileId}
                  buttonClassName="bg-zinc-950 focus:border-violet-500"
                  options={[
                    { value: '', label: 'Direct connection (no SSH tunnel)' },
                    ...activeProject.sshProfiles.map((p) => ({
                      value: p.id,
                      label: `${p.name} (${p.username}@${p.host}:${p.port})`,
                    })),
                  ]}
                />
              </div>
            </>
          )}

          {feedback && (
            <div
              className={`flex items-start gap-2 rounded border p-2 ${
                feedback.kind === 'success'
                  ? 'border-emerald-800/70 bg-emerald-950/35 text-emerald-300'
                  : 'border-red-800/60 bg-red-950/30 text-red-300'
              }`}
            >
              {feedback.kind === 'success' && <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />}
              <span>{feedback.text}</span>
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-4 py-3">
          <button
            type="button"
            onClick={closeConnectionModal}
            className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleTest()}
            disabled={testing || saving}
            className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
          >
            <PlugZap className="h-3.5 w-3.5 text-sky-400" />
            {testing ? 'Testing…' : 'Test'}
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving || testing}
            className="rounded bg-emerald-600 px-3.5 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}
