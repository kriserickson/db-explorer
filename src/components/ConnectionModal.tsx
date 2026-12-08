import { useState } from 'react';
import { Database, Lock, X } from 'lucide-react';
import { api } from '../api/client';
import type { ConnectionConfig, DatabaseKind, SqlServerAuthMode } from '../api/types';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

export function ConnectionModal() {
  const { activeProjectId, showConnectionModal, setShowConnectionModal, bootstrap, setStatusMessage } =
    useWorkspaceStore();

  const [name, setName] = useState('New Connection');
  const [kind, setKind] = useState<DatabaseKind>('SqlServer');
  const [host, setHost] = useState('(localdb)\\MSSQLLocalDB');
  const [port, setPort] = useState('');
  const [database, setDatabase] = useState('master');
  const [filePath, setFilePath] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [sqlServerAuthMode, setSqlServerAuthMode] = useState<SqlServerAuthMode>('WindowsIntegrated');
  const [useSsh, setUseSsh] = useState(false);
  const [sshHost, setSshHost] = useState('');
  const [sshUser, setSshUser] = useState('');
  const [sshKeyPath, setSshKeyPath] = useState('');
  const [sshPassphrase, setSshPassphrase] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (!showConnectionModal || !activeProjectId) return null;

  const handleKindChange = (next: DatabaseKind) => {
    setKind(next);
    if (next === 'SqlServer') {
      setHost('(localdb)\\MSSQLLocalDB');
      setPort('');
      setDatabase('master');
    } else if (next === 'Postgres') {
      setHost('localhost');
      setPort('5432');
      setDatabase('postgres');
    } else if (next === 'MySql') {
      setHost('localhost');
      setPort('3306');
      setDatabase('');
    } else if (next === 'Firebird') {
      setHost('localhost');
      setPort('3050');
      setFilePath('C:\\data\\app.fdb');
      setUsername('SYSDBA');
    } else {
      setFilePath('');
    }
  };

  const handleSaveAndTest = async () => {
    setSaving(true);
    setFeedback(null);
    try {
      let sshProfileId: string | undefined;
      if (useSsh && sshHost.trim()) {
        const profile = await api.upsertSshProfile(
          activeProjectId,
          {
            id: '',
            name: `${name} SSH`,
            host: sshHost.trim(),
            port: 22,
            username: sshUser.trim(),
            authType: sshKeyPath.trim() ? 'PrivateKey' : 'Password',
            privateKeyPath: sshKeyPath.trim() || null,
          },
          sshPassphrase || undefined
        );
        sshProfileId = profile.id;
      }

      const config: ConnectionConfig = {
        id: '',
        name: name.trim(),
        kind,
        host: kind === 'Sqlite' ? null : host.trim() || null,
        port: port ? Number(port) : null,
        database: database.trim() || null,
        filePath: filePath.trim() || null,
        username: username.trim() || null,
        sqlServerAuthMode,
        encrypt: true,
        trustServerCertificate: true,
        sshProfileId: sshProfileId ?? null,
      };

      const saved = await api.upsertConnection(activeProjectId, config, password || undefined);
      const test = await api.testConnection(activeProjectId, saved.id);
      await bootstrap();

      if (test.success) {
        setStatusMessage(`Connected to ${saved.name} (${test.latencyMs} ms)`);
        setShowConnectionModal(false);
      } else {
        setFeedback(`Saved, but connection test failed: ${test.message}`);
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
            Add Database Connection
          </div>
          <button
            onClick={() => setShowConnectionModal(false)}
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
              <input
                className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                placeholder="C:\data\app.sqlite"
                value={filePath}
                onChange={(e) => setFilePath(e.target.value)}
              />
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
                  {kind === 'Firebird' ? 'Firebird .fdb File Path (on server)' : 'Database Name'}
                </label>
                <input
                  className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                  value={kind === 'Firebird' ? filePath : database}
                  onChange={(e) => (kind === 'Firebird' ? setFilePath(e.target.value) : setDatabase(e.target.value))}
                />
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

              {(kind !== 'SqlServer' || sqlServerAuthMode === 'SqlLogin' || sqlServerAuthMode === 'AzureActiveDirectoryInteractive') && (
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
                      <label className="mb-1 block text-zinc-400">Password (stored encrypted)</label>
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

              {/* SSH Tunnel Toggle */}
              <div className="rounded border border-zinc-800 bg-zinc-900/50 p-3">
                <label className="flex cursor-pointer items-center gap-2 text-zinc-200">
                  <input type="checkbox" checked={useSsh} onChange={(e) => setUseSsh(e.target.checked)} />
                  <Lock className="h-3.5 w-3.5 text-sky-400" />
                  Connect through SSH Tunnel
                </label>
                {useSsh && (
                  <div className="mt-3 grid grid-cols-2 gap-2.5">
                    <input
                      className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-zinc-100"
                      placeholder="Bastion Host"
                      value={sshHost}
                      onChange={(e) => setSshHost(e.target.value)}
                    />
                    <input
                      className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-zinc-100"
                      placeholder="SSH Username"
                      value={sshUser}
                      onChange={(e) => setSshUser(e.target.value)}
                    />
                    <input
                      className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-zinc-100"
                      placeholder="Private key path (optional)"
                      value={sshKeyPath}
                      onChange={(e) => setSshKeyPath(e.target.value)}
                    />
                    <input
                      type="password"
                      className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-zinc-100"
                      placeholder="Passphrase or SSH password"
                      value={sshPassphrase}
                      onChange={(e) => setSshPassphrase(e.target.value)}
                    />
                  </div>
                )}
              </div>
            </>
          )}

          {feedback && (
            <div className="rounded border border-red-800/60 bg-red-950/30 p-2 text-red-300">{feedback}</div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-zinc-800 px-4 py-3">
          <button
            onClick={() => setShowConnectionModal(false)}
            className="rounded border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            onClick={() => void handleSaveAndTest()}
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
