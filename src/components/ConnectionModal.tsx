import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Copy, Database, Eye, FolderOpen, KeyRound, Lock, PlugZap, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { api } from '../api/client';
import type { ConnectionConfig, ConnectionEnvironment, DatabaseKind, SqlServerAuthMode } from '../api/types';
import { confirmDialog } from '../store/useDialogStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { isMultiDatabaseKind, isSystemDatabase } from '../utils/databaseVisibility';
import { offerAzureFirewallRule, retryWithAzureFirewall } from '../utils/azureFirewall';
import { isTauriRuntime, pickFile } from '../utils/nativeDialogs';
import { FlatSelect } from './FlatSelect';

export function ConnectionModal() {
  const {
    projects,
    activeProjectId,
    databasesByConn,
    showConnectionModal,
    editingConnection,
    openConnectionModal,
    closeConnectionModal,
    duplicateConnection,
    reloadProjects,
    loadDatabases,
    refreshSchema,
    setShowSshModal,
    setStatusMessage,
  } = useWorkspaceStore();

  const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

  const [name, setName] = useState('New Connection');
  const [environment, setEnvironment] = useState<ConnectionEnvironment>('Unspecified');
  const [readOnly, setReadOnly] = useState(false);
  const [kind, setKind] = useState<DatabaseKind>('SqlServer');
  const [host, setHost] = useState('(localdb)\\MSSQLLocalDB');
  const [port, setPort] = useState('');
  const [database, setDatabase] = useState('master');
  const [filePath, setFilePath] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const [sqlServerAuthMode, setSqlServerAuthMode] = useState<SqlServerAuthMode>('WindowsIntegrated');
  const [sshProfileId, setSshProfileId] = useState<string>('');
  const [encrypt, setEncrypt] = useState(true);
  const [trustServerCertificate, setTrustServerCertificate] = useState(true);
  const [showAllDatabases, setShowAllDatabases] = useState(true);
  const [selectedDatabases, setSelectedDatabases] = useState<string[]>([]);
  const [availableDatabases, setAvailableDatabases] = useState<string[]>([]);
  const [dbFilter, setDbFilter] = useState('');
  const [loadingDbs, setLoadingDbs] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [duplicating, setDuplicating] = useState(false);

  const editingConnId = editingConnection?.id ?? null;
  const cachedDatabasesForEditing = editingConnId ? databasesByConn[editingConnId] : undefined;

  // Initialize form draft ONLY when opening the modal or switching which connection is edited
  useEffect(() => {
    if (!showConnectionModal) return;
    setFeedback(null);
    setPassword('');
    setClearPassword(false);
    setDbFilter('');

    if (editingConnection) {
      setName(editingConnection.name);
      setKind(editingConnection.kind);
      setEnvironment(editingConnection.environment ?? 'Unspecified');
      setReadOnly(editingConnection.readOnly ?? false);
      setHost(editingConnection.host ?? '');
      setPort(editingConnection.port ? String(editingConnection.port) : '');
      setDatabase(editingConnection.database ?? '');
      setFilePath(editingConnection.filePath ?? '');
      setUsername(editingConnection.username ?? '');
      setSqlServerAuthMode(editingConnection.sqlServerAuthMode ?? 'SqlLogin');
      setSshProfileId(editingConnection.sshProfileId ?? '');
      setEncrypt(editingConnection.encrypt ?? true);
      setTrustServerCertificate(editingConnection.trustServerCertificate ?? true);
      const vis = editingConnection.visibleDatabases;
      setShowAllDatabases(vis === null || vis === undefined);
      setSelectedDatabases(vis ? [...vis] : []);
      const cached = useWorkspaceStore.getState().databasesByConn[editingConnection.id] ?? [];
      setAvailableDatabases(Array.from(new Set([...cached, ...(vis ?? [])])));
    } else {
      setName('LocalDB (SQL Server)');
      setKind('SqlServer');
      setEnvironment('Unspecified');
      setReadOnly(false);
      setHost('(localdb)\\MSSQLLocalDB');
      setPort('');
      setDatabase('master');
      setFilePath('');
      setUsername('');
      setSqlServerAuthMode('WindowsIntegrated');
      setSshProfileId('');
      setEncrypt(true);
      setTrustServerCertificate(true);
      setShowAllDatabases(true);
      setSelectedDatabases([]);
      setAvailableDatabases([]);
    }
  }, [showConnectionModal, editingConnection]);

  // Merge newly loaded server databases independently so background sidebar loads never wipe form edits or password
  useEffect(() => {
    if (!showConnectionModal || !editingConnId || !cachedDatabasesForEditing || cachedDatabasesForEditing.length === 0) {
      return;
    }
    setAvailableDatabases((prev) => Array.from(new Set([...prev, ...cachedDatabasesForEditing])));
  }, [showConnectionModal, editingConnId, cachedDatabasesForEditing]);

  const filteredAvailableDbs = useMemo(() => {
    const q = dbFilter.trim().toLowerCase();
    if (!q) return availableDatabases;
    return availableDatabases.filter((d) => d.toLowerCase().includes(q));
  }, [availableDatabases, dbFilter]);

  if (!showConnectionModal || !activeProject) return null;

  const isMultiDb = isMultiDatabaseKind(kind);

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
    environment,
    readOnly,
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
    visibleDatabases: isMultiDb ? (showAllDatabases ? null : selectedDatabases) : null,
  });

  const handleLoadServerDatabases = async () => {
    if (!isMultiDb) return;
    setLoadingDbs(true);
    setFeedback(null);
    try {
      const res = await retryWithAzureFirewall(() => api.listAdHocDatabases(
        activeProject.id,
        buildConfig(),
        clearPassword ? undefined : password || undefined,
        clearPassword
      ));
      setAvailableDatabases(res.databases);
      if (showAllDatabases) {
        setSelectedDatabases(res.databases);
      }
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: `Could not load databases: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setLoadingDbs(false);
    }
  };

  const toggleDatabaseVisibility = (dbName: string) => {
    const baseList = showAllDatabases ? availableDatabases : selectedDatabases;
    const exists = baseList.some((d) => d.toLowerCase() === dbName.toLowerCase());
    const next = exists
      ? baseList.filter((d) => d.toLowerCase() !== dbName.toLowerCase())
      : [...baseList, dbName];
    setShowAllDatabases(false);
    setSelectedDatabases(next);
  };

  const handleTest = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const cfg = buildConfig();
      const testConnection = () => api.testConnectionConfig(
        activeProject.id,
        cfg,
        clearPassword ? undefined : password || undefined,
        clearPassword
      );
      let test = await testConnection();
      if (test.azureFirewall && await offerAzureFirewallRule(test.azureFirewall)) test = await testConnection();
      if (test.success) {
        setFeedback({
          kind: 'success',
          text: `Connection succeeded (${test.latencyMs} ms${test.serverVersion ? ` · ${test.serverVersion}` : ''})`,
        });
        if (isMultiDb && availableDatabases.length === 0) {
          void api
            .listAdHocDatabases(activeProject.id, cfg, clearPassword ? undefined : password || undefined, clearPassword)
            .then((res) => {
              setAvailableDatabases(res.databases);
              if (showAllDatabases) setSelectedDatabases(res.databases);
            })
            .catch(() => {
              // Best-effort database preload after successful test
            });
        }
      } else {
        setFeedback({ kind: 'error', text: `Connection test failed: ${test.message}` });
      }
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const handleDuplicate = async () => {
    if (!editingConnection) return;
    setDuplicating(true);
    setFeedback(null);
    try {
      const created = await duplicateConnection(editingConnection.id);
      if (created) {
        openConnectionModal(created);
      }
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setDuplicating(false);
    }
  };

  const handleSave = async () => {
    if (environment === 'Production' && !readOnly &&
        (editingConnection?.environment !== 'Production' || editingConnection.readOnly)) {
      const approved = await confirmDialog({
        title: 'Allow writes on this production connection?',
        message: 'Queries, grid edits, and imports will be able to change production data with the configured credentials.',
        confirmLabel: 'Allow Production Writes',
        destructive: true,
      });
      if (!approved) return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const saved = await api.upsertConnection(
        activeProject.id,
        buildConfig(),
        clearPassword ? undefined : password || undefined,
        clearPassword
      );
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
      <div className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 text-xs shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800 px-4 py-3">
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

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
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

          <div className="grid grid-cols-2 items-end gap-3 rounded border border-zinc-800 bg-zinc-900/70 p-3">
            <div>
              <span className="mb-1 block text-zinc-400">Environment</span>
              <FlatSelect
                ariaLabel="Connection environment"
                value={environment}
                options={(['Unspecified', 'Development', 'Test', 'Staging', 'Production'] as const)
                  .map((value) => ({ value, label: value }))}
                onChange={(value) => {
                  setEnvironment(value as ConnectionEnvironment);
                  if (value === 'Production') setReadOnly(true);
                }}
              />
            </div>
            <label className="flex items-center gap-2 py-2 text-zinc-200">
              <input type="checkbox" checked={readOnly} onChange={(event) => setReadOnly(event.target.checked)} />
              Read-only connection
            </label>
            {readOnly && kind === 'SqlServer' && (
              <p className="col-span-2 text-xs text-zinc-400">SQL Server uses an app-level guard. Use a read-only database login for server-side enforcement.</p>
            )}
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
                        Password
                        {editingConnection?.secretRef
                          ? clearPassword
                            ? ' (will be removed on save)'
                            : ' (leave blank to keep)'
                          : ''}
                      </label>
                      <input
                        type="password"
                        className="w-full rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-zinc-100 outline-none focus:border-sky-500"
                        value={password}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          if (e.target.value) setClearPassword(false);
                        }}
                      />
                      {editingConnection?.secretRef && !password && (
                        <button
                          type="button"
                          onClick={() => setClearPassword((prev) => !prev)}
                          className="mt-1 flex items-center gap-1 text-[11px] text-red-400 hover:text-red-300"
                        >
                          <Trash2 className="h-3 w-3" />
                          {clearPassword ? 'Keep saved password instead' : 'Remove saved password'}
                        </button>
                      )}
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

              {/* Visible Databases Picker (Multi-DB Engines) */}
              {isMultiDb && (
                <div className="rounded border border-zinc-800 bg-zinc-900/50 p-3">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 font-medium text-zinc-200">
                      <Eye className="h-3.5 w-3.5 text-sky-400" />
                      Visible Databases
                    </span>
                    <button
                      type="button"
                      disabled={loadingDbs}
                      onClick={() => void handleLoadServerDatabases()}
                      className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${loadingDbs ? 'animate-spin' : ''}`} />
                      {loadingDbs ? 'Loading…' : 'Load Databases'}
                    </button>
                  </div>

                  <label className="flex cursor-pointer items-center gap-2 text-zinc-300">
                    <input
                      type="checkbox"
                      checked={showAllDatabases}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setShowAllDatabases(checked);
                        if (!checked && selectedDatabases.length === 0 && availableDatabases.length > 0) {
                          setSelectedDatabases([...availableDatabases]);
                        }
                      }}
                      className="accent-sky-500"
                    />
                    <span>Show all databases (default)</span>
                  </label>

                  {!showAllDatabases && (
                    <div className="mt-2.5 space-y-2">
                      {availableDatabases.length === 0 ? (
                        <div className="text-[11px] text-zinc-500">
                          Click &ldquo;Load Databases&rdquo; to fetch databases from the server and pick which ones to display.
                        </div>
                      ) : (
                        <>
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex min-w-0 flex-1 items-center gap-1 rounded border border-zinc-800 bg-zinc-950 px-2 py-1">
                              <Search className="h-3 w-3 text-zinc-500" />
                              <input
                                value={dbFilter}
                                onChange={(e) => setDbFilter(e.target.value)}
                                placeholder="Filter databases…"
                                className="w-full bg-transparent text-[11px] text-zinc-200 outline-none placeholder:text-zinc-600"
                              />
                            </div>
                            <div className="flex items-center gap-1 text-[10px]">
                              <button
                                type="button"
                                onClick={() => setSelectedDatabases([...availableDatabases])}
                                className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 text-zinc-300 hover:bg-zinc-800"
                              >
                                All
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setSelectedDatabases(availableDatabases.filter((d) => !isSystemDatabase(kind, d)))
                                }
                                className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 text-zinc-300 hover:bg-zinc-800"
                              >
                                User Only
                              </button>
                              <button
                                type="button"
                                onClick={() => setSelectedDatabases([])}
                                className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 text-zinc-300 hover:bg-zinc-800"
                              >
                                None
                              </button>
                            </div>
                          </div>

                          <div className="max-h-36 space-y-0.5 overflow-y-auto rounded border border-zinc-800 bg-zinc-950 p-1.5">
                            {filteredAvailableDbs.map((dbName) => {
                              const checked = selectedDatabases.some(
                                (d) => d.toLowerCase() === dbName.toLowerCase()
                              );
                              const isSys = isSystemDatabase(kind, dbName);
                              return (
                                <label
                                  key={dbName}
                                  className="flex cursor-pointer items-center justify-between rounded px-1.5 py-1 hover:bg-zinc-900"
                                >
                                  <span className="flex min-w-0 items-center gap-2">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={() => toggleDatabaseVisibility(dbName)}
                                      className="accent-sky-500"
                                    />
                                    <span className="truncate font-mono text-[11px] text-zinc-200">{dbName}</span>
                                  </span>
                                  {isSys && (
                                    <span className="ml-2 shrink-0 rounded bg-zinc-800 px-1 py-0.5 text-[9px] text-zinc-400">
                                      system
                                    </span>
                                  )}
                                </label>
                              );
                            })}
                          </div>
                          <div className="text-[10px] text-zinc-500">
                            {selectedDatabases.length} of {availableDatabases.length} database(s) selected
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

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

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-zinc-800 px-4 py-3">
          <div>
            {editingConnection && (
              <button
                type="button"
                onClick={() => void handleDuplicate()}
                disabled={testing || saving || duplicating}
                className="flex items-center gap-1.5 rounded border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-50"
                title="Create a copy of this connection"
              >
                <Copy className="h-3.5 w-3.5" />
                {duplicating ? 'Duplicating…' : 'Duplicate'}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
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
              disabled={testing || saving || duplicating}
              className="flex items-center gap-1.5 rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
            >
              <PlugZap className="h-3.5 w-3.5 text-sky-400" />
              {testing ? 'Testing…' : 'Test'}
            </button>
            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={saving || testing || duplicating}
              className="rounded bg-emerald-600 px-3.5 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
