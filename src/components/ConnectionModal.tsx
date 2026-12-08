import { useEffect, useState } from 'react';
import { Database, FolderOpen, KeyRound, Lock, X } from 'lucide-react';
import { api } from '../api/client';
import type { ConnectionConfig, DatabaseKind, SqlServerAuthMode } from '../api/types';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { isTauriRuntime, pickFile } from '../utils/nativeDialogs';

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
  const [feedback, setFeedback] = useState<string | null>(null);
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

  const handleSave = async (runTest: boolean) => {
    setSaving(true);
    setFeedback(null);
    try {
      const config: ConnectionConfig = {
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
      };

      const saved = await api.upsertConnection(activeProject.id, config, password || undefined);
      await reloadProjects();

      if (runTest) {
        const test = await api.testConnection(activeProject.id, saved.id);
        if (test.success) {
          setStatusMessage(`Connected to ${saved.name} (${test.latencyMs} ms${test.serverVersion ? ` · ${test.serverVersion}` : ''})`);
          void loadDatabases(saved.id);
          void refreshSchema(saved.id, true, saved.database ?? null);
          closeConnectionModal();
        } else {
          setFeedback(`Saved, but connection test failed: ${test.message}`);
        }
      } else {
        setStatusMessage(`Saved connection "${saved.name}"`);
        closeConnectionModal();
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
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
              <select
                className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                value={kind}
                onChange={(e) => handleKindChange(e.target.value as DatabaseKind)}
              >
                <option value="SqlServer">SQL Server / LocalDB / Azure SQL</option>
                <option value="Postgres">PostgreSQL</option>
                <option value="MySql">MySQL / MariaDB</option>
                <option value="Firebird">Firebird (2.x–5.x)</option>
                <option value="Sqlite">SQLite</option>
              </select>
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
                  <select
                    className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                    value={sqlServerAuthMode}
                    onChange={(e) => setSqlServerAuthMode(e.target.value as SqlServerAuthMode)}
                  >
                    <option value="WindowsIntegrated">Windows Integrated Auth / LocalDB</option>
                    <option value="SqlLogin">SQL Server Login</option>
                    <option value="AzureActiveDirectoryInteractive">Azure Entra ID (Interactive MFA)</option>
                    <option value="AzureActiveDirectoryDefault">Azure Entra ID (Default Credential)</option>
                  </select>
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
                <select
                  className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-zinc-100 outline-none focus:border-violet-500"
                  value={sshProfileId}
                  onChange={(e) => setSshProfileId(e.target.value)}
                >
                  <option value="">Direct connection (no SSH tunnel)</option>
                  {activeProject.sshProfiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.username}@{p.host}:{p.port})
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}

          {feedback && (
            <div className="rounded border border-red-800/60 bg-red-950/30 p-2 text-red-300">{feedback}</div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-4 py-3">
          <button
            onClick={closeConnectionModal}
            className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            onClick={() => void handleSave(false)}
            disabled={saving}
            className="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
          >
            Save Only
          </button>
          <button
            onClick={() => void handleSave(true)}
            disabled={saving}
            className="rounded bg-emerald-600 px-3.5 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {saving ? 'Testing…' : 'Save & Test'}
          </button>
        </div>
      </div>
    </div>
  );
}
