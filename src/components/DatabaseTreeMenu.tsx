
import { useState } from 'react';
import { api } from '../api/client';
import type { ConnectionConfig, DatabaseKind, SchemaTableInfo } from '../api/types';
import { alertDialog, confirmDialog, promptDialog } from '../store/useDialogStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { retryWithAzureFirewall } from '../utils/azureFirewall';
import { isMultiDatabaseKind } from '../utils/databaseVisibility';
import { isTauriRuntime, pickFile, pickSaveFile } from '../utils/nativeDialogs';
import { buildPreviewTableSql, formatQualifiedObject, quoteIdentifier } from '../utils/sqlFormatting';
import { ContextMenu, type MenuAnchor, type MenuItem } from './ContextMenu';
import { CsvImportDialog } from './CsvImportDialog';
import { DataCompareDialog } from './DataCompareDialog';
import { ErDiagramDialog } from './ErDiagramDialog';
import { SandboxDataDialog } from './SandboxDataDialog';
import { SessionMonitorDialog } from './SessionMonitorDialog';
import { SchemaCompareDialog } from './SchemaCompareDialog';
import { TableDesigner } from './TableDesigner';

export interface DatabaseTreeTarget {
  projectId: string;
  connection: ConnectionConfig;
  database: string | null;
  object?: SchemaTableInfo;
  isConnectionNode?: boolean;
}

export interface DatabaseMenuState {
  anchor: MenuAnchor;
  target: DatabaseTreeTarget;
}

interface TransferFormat {
  name: string;
  extensions: string[];
  tool?: string;
  serverPath?: boolean;
  newDestination?: 'database' | 'path';
}

function transferFormat(connection: ConnectionConfig): TransferFormat {
  switch (connection.kind) {
    case 'Sqlite': return { name: 'SQLite database', extensions: ['sqlite', 'sqlite3', 'db'] };
    case 'Postgres': return { name: 'PostgreSQL archive', extensions: ['dump', 'backup'], tool: 'pg_dump or pg_restore' };
    case 'MySql': return { name: 'MySQL dump', extensions: ['sql'], tool: 'the matching MySQL or MariaDB client tools' };
    case 'Firebird': return { name: 'Firebird backup', extensions: ['fbk'], tool: 'gbak', newDestination: 'path' };
    case 'SqlServer':
      return /^(?:tcp:)?[a-z0-9-]+\.database\.(?:windows\.net|usgovcloudapi\.net|chinacloudapi\.cn)(?:,\d+)?$/i.test(connection.host?.trim() ?? '')
        ? { name: 'Azure SQL BACPAC', extensions: ['bacpac'], newDestination: 'database' }
        : { name: 'SQL Server backup', extensions: ['bak'], serverPath: true, newDestination: 'database' };
  }
}

function defaultSchema(kind: DatabaseKind, database: string | null) {
  switch (kind) {
    case 'SqlServer': return 'dbo';
    case 'Postgres': return 'public';
    case 'MySql': return database ?? '';
    default: return '';
  }
}

export function DatabaseTreeMenu({ menu, close }: { menu: DatabaseMenuState | null; close: () => void }) {
  const [design, setDesign] = useState<{ target: DatabaseTreeTarget; mode: 'new' | 'edit' } | null>(null);
  const [ddl, setDdl] = useState<{ target: DatabaseTreeTarget; title: string; sql: string } | null>(null);
  const [transferring, setTransferring] = useState(false);
  const [comparison, setComparison] = useState<DatabaseTreeTarget | null>(null);
  const [dataComparison, setDataComparison] = useState<DatabaseTreeTarget | null>(null);
  const [diagram, setDiagram] = useState<DatabaseTreeTarget | null>(null);
  const [monitor, setMonitor] = useState<DatabaseTreeTarget | null>(null);
  const [sandbox, setSandbox] = useState<DatabaseTreeTarget | null>(null);
  const [csv, setCsv] = useState<DatabaseTreeTarget | null>(null);
  const {
    openScratchTab,
    openTableRows,
    setStatusMessage,
    refreshSchema,
    loadDatabases,
    openConnectionModal,
    duplicateConnection,
    deleteConnection,
  } = useWorkspaceStore();

  const task = (action: () => Promise<void>) => () => {
    void action().catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      setStatusMessage(message);
      return alertDialog({ title: 'Database action failed', message });
    });
  };

  const openScript = (target: DatabaseTreeTarget, title: string, sql: string, refreshSchemaAfterRun = false) =>
    openScratchTab({
      projectId: target.projectId, title, content: sql, connectionId: target.connection.id,
      database: target.database, refreshSchemaAfterRun,
    });

  const refresh = async (target: DatabaseTreeTarget) => {
    if (useWorkspaceStore.getState().activeProjectId === target.projectId) {
      await refreshSchema(target.connection.id, true, target.database);
    }
  };

  const transfer = async (target: DatabaseTreeTarget, operation: 'import' | 'export') => {
    const format = transferFormat(target.connection);
    const importing = operation === 'import';
    const databaseName = target.database ?? target.connection.database ?? target.connection.name;
    const title = `${importing ? 'Import' : 'Export'} ${format.name}`;
    let path: string | null;
    let destination: string | undefined;
    const usePathDialog = format.serverPath || !isTauriRuntime();
    const fileLabel = format.serverPath ? 'File path on the SQL Server host' : 'Local file path';
    const destinationLabel = format.newDestination === 'path' ? 'New database path or alias on the Firebird server' : 'New database name';

    if (usePathDialog) {
      const fields = [{ key: 'path', label: fileLabel, required: true }];
      if (importing && format.newDestination) fields.push({ key: 'target', label: destinationLabel, required: true });
      const values = await promptDialog({
        title, message: format.tool ? `Requires ${format.tool}.` : undefined,
        fields, confirmLabel: 'Continue',
      });
      if (!values) return;
      path = values.path.trim();
      destination = values.target?.trim();
    } else {
      const filters = [{ name: format.name, extensions: format.extensions }];
      const fileName = databaseName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') + '.' + format.extensions[0];
      path = importing ? await pickFile(title, filters) : await pickSaveFile(title, fileName, filters);
      if (!path) return;
      if (importing && format.newDestination) {
        const values = await promptDialog({
          title, fields: [{ key: 'target', label: destinationLabel, required: true }], confirmLabel: 'Continue',
        });
        if (!values) return;
        destination = values.target.trim();
      }
    }

    if (importing || format.serverPath || !isTauriRuntime()) {
      const importTarget = destination ?? databaseName;
      const warning = importing
        ? (format.newDestination ? '' : target.connection.kind === 'Sqlite' ?
          '\n\nThis replaces the contents of the selected database.' :
          '\n\nThe archive can create or change objects and data in the selected database.')
        : '\n\nAn existing backup at this path can be replaced.';
      const message = importing
        ? `Import ${path} into ${importTarget} on ${target.connection.name}?${warning}`
        : `Export ${databaseName} to ${path}?${warning}`;
      if (!await confirmDialog({ title, message, confirmLabel: importing ? 'Import' : 'Export', destructive: importing && !format.newDestination })) return;
    }

    setTransferring(true);
    setStatusMessage(`${importing ? 'Importing' : 'Exporting'} ${databaseName}…`);
    try {
      await retryWithAzureFirewall(() =>
        api.transferDatabase(target.projectId, target.connection.id, target.database, operation, path, destination));
      if (importing && useWorkspaceStore.getState().activeProjectId === target.projectId) {
        if (!format.newDestination) await refresh(target);
        else if (target.connection.kind !== 'Firebird') await loadDatabases(target.connection.id);
      }
      setStatusMessage(importing ? `Imported into ${destination ?? databaseName}` : `Exported ${databaseName} to ${path}`);
    } finally {
      setTransferring(false);
    }
  };

  const itemsFor = (target: DatabaseTreeTarget): MenuItem[] => {
    const { projectId, connection, database, object, isConnectionNode } = target;
    const readOnlyReason = connection.readOnly ? 'This connection is read-only.' : undefined;
    const newTable: MenuItem = { label: 'New Table…', action: () => setDesign({ target, mode: 'new' }), disabledReason: readOnlyReason };
    const connectionManageItems: MenuItem[] = [
      { label: 'Edit Connection…', action: () => openConnectionModal(connection) },
      { label: 'Duplicate Connection', action: task(async () => { await duplicateConnection(connection.id); }) },
      {
        label: 'Delete Connection…',
        destructive: true,
        action: task(async () => {
          const ok = await confirmDialog({
            title: 'Delete Connection',
            message: `Delete connection "${connection.name}"?`,
            confirmLabel: 'Delete',
            destructive: true,
          });
          if (ok) await deleteConnection(connection.id);
        }),
      },
    ];
    if (!object) {
      if (isConnectionNode && isMultiDatabaseKind(connection.kind)) {
        return [
          ...connectionManageItems.slice(0, 2),
          {
            label: 'Refresh Databases',
            action: task(async () => {
              if (useWorkspaceStore.getState().activeProjectId === target.projectId) {
                await loadDatabases(connection.id);
              }
            }),
          },
          connectionManageItems[2],
        ];
      }
      const reason = transferring ? 'A database transfer is in progress.' : undefined;
      const format = transferFormat(connection);
      return [
        newTable,
        { label: 'Compare Schemas…', action: () => setComparison(target) },
        { label: 'Compare Data…', action: () => setDataComparison(target) },
        { label: 'ER Diagram…', action: () => setDiagram(target) },
        { label: 'Sessions and Locks…', action: () => setMonitor(target) },
        { label: `Import ${format.name}…`, action: task(() => transfer(target, 'import')), disabledReason: readOnlyReason ?? reason },
        { label: `Export ${format.name}…`, action: task(() => transfer(target, 'export')), disabledReason: reason },
        { label: 'Refresh Schema', action: task(() => refresh(target)) },
        ...(isConnectionNode ? connectionManageItems : []),
      ];
    }

    const isView = object.objectType === 'VIEW';
    const objectLabel = isView ? 'View' : 'Table';
    const qualified = formatQualifiedObject(connection.kind, object.schema, object.name);
    const drop = `DROP ${isView ? 'VIEW' : 'TABLE'} ${qualified};`;
    const fetchDdl = async () =>
      (await retryWithAzureFirewall(() => api.getObjectDdl(projectId, connection.id, database, object.schema, object.name))).sql;
    const script = (label: string, sql: string, refreshSchemaAfterRun = false): MenuItem => ({
      label, action: () => openScript(target, `${label} ${object.name}`, sql, refreshSchemaAfterRun),
    });
    const columns = object.columns.filter((column) => !column.isAutoIncrement)
      .map((column) => quoteIdentifier(connection.kind, column.name));
    const scripts: MenuItem[] = [
      { label: 'CREATE', action: task(async () => openScript(target, `CREATE ${object.name}`, await fetchDdl(), true)) },
      script('DROP', drop, true),
      { label: 'DROP and CREATE', action: task(async () => {
        const separator = connection.kind === 'SqlServer' ? '\nGO\n\n' : '\n\n';
        openScript(target, `DROP and CREATE ${object.name}`, drop + separator + await fetchDdl(), true);
      }) },
      script('SELECT', buildPreviewTableSql(connection.kind, object.schema, object.name)),
    ];
    if (!isView) {
      if (columns.length) {
        scripts.push(
          script('INSERT', `INSERT INTO ${qualified} (${columns.join(', ')})\nVALUES (${columns.map(() => 'NULL /* value */').join(', ')});`),
          script('UPDATE', `UPDATE ${qualified}\nSET ${columns[0]} = NULL /* value */\nWHERE 1 = 0; /* replace with a filter */`),
        );
      }
      scripts.push(script('DELETE', `DELETE FROM ${qualified}\nWHERE 1 = 0; /* replace with a filter */`));
    }

    return [
      { label: 'Select All Rows', action: task(() => openTableRows(connection, database, object.schema, object.name)) },
      { label: 'Compare Data…', action: () => setDataComparison(target) },
      ...(!isView ? [{ label: 'ER Diagram…', action: () => setDiagram(target) }] : []),
      { label: 'Show DDL', action: task(async () => setDdl({ target, title: object.name, sql: await fetchDdl() })) },
      { label: `Script ${objectLabel} As`, children: scripts },
      ...(!isView ? [{
        label: 'Design…', action: () => setDesign({ target, mode: 'edit' } as const), disabledReason: readOnlyReason,
      }] : []),
      newTable,
      ...(!isView ? [{
        label: 'Import CSV…', action: () => setCsv(target), disabledReason: readOnlyReason,
      }, {
        label: 'Generate Test Data…', action: () => setSandbox(target),
        disabledReason: readOnlyReason ?? (['Development', 'Test'].includes(connection.environment ?? '')
          ? undefined : 'Choose a Development or Test environment in connection settings.'),
      }, {
        label: 'Rename…',
        disabledReason: readOnlyReason ?? (connection.kind === 'Firebird' ? 'Firebird does not support renaming a table in place.' : undefined),
        action: task(async () => {
          const values = await promptDialog({
            title: `Rename ${objectLabel}`,
            fields: [{ key: 'name', label: 'New name', defaultValue: object.name, required: true }],
            confirmLabel: 'Rename',
          });
          const name = values?.name.trim();
          if (!name || name === object.name) return;
          await retryWithAzureFirewall(() =>
            api.changeObject(projectId, connection.id, database, object.schema, object.name, object.objectType, 'rename', name));
          await refresh(target);
          setStatusMessage(`Renamed ${qualified} to ${name}`);
        }),
      }] : []),
      {
        label: `Delete ${objectLabel}…`, destructive: true, disabledReason: readOnlyReason,
        action: task(async () => {
          const ok = await confirmDialog({
            title: `Delete ${objectLabel}`,
            message: `Permanently delete ${qualified} from ${database ?? connection.name}?`,
            confirmLabel: 'Delete', destructive: true,
          });
          if (!ok) return;
          await retryWithAzureFirewall(() =>
            api.changeObject(projectId, connection.id, database, object.schema, object.name, object.objectType, 'drop'));
          await refresh(target);
          setStatusMessage(`Deleted ${qualified}`);
        }),
      },
    ];
  };

  return (
    <>
      {menu && <ContextMenu anchor={menu.anchor} items={itemsFor(menu.target)} close={close} />}
      {comparison && <SchemaCompareDialog source={comparison} close={() => setComparison(null)} />}
      {dataComparison && <DataCompareDialog source={dataComparison} close={() => setDataComparison(null)} />}
      {csv && <CsvImportDialog target={csv} close={() => setCsv(null)} />}
      {diagram && <ErDiagramDialog target={diagram} close={() => setDiagram(null)} />}
      {monitor && <SessionMonitorDialog target={monitor} close={() => setMonitor(null)} />}
      {sandbox && <SandboxDataDialog target={sandbox} close={() => setSandbox(null)} />}
      {design && <TableDesigner kind={design.target.connection.kind}
        schema={design.target.object?.schema ?? defaultSchema(design.target.connection.kind, design.target.database)}
        table={design.mode === 'edit' ? design.target.object : undefined}
        close={() => setDesign(null)} openScript={(title, sql) => openScript(design.target, title, sql, true)} />}
      {ddl && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs" onClick={() => setDdl(null)}>
          <section role="dialog" aria-modal="true" aria-labelledby="ddl-title"
            onKeyDown={(event) => { if (event.key === 'Escape') setDdl(null); }}
            className="flex h-[70vh] w-full max-w-3xl flex-col rounded-lg border border-zinc-700 bg-zinc-950 p-4 text-xs text-zinc-200 shadow-2xl"
            onClick={(event) => event.stopPropagation()}>
            <h2 id="ddl-title" className="mb-3 text-sm font-semibold">DDL for {ddl.title}</h2>
            <textarea autoFocus aria-label="DDL script" readOnly value={ddl.sql} spellCheck={false}
              className="min-h-0 flex-1 resize-none rounded border border-zinc-800 bg-zinc-900 p-3 font-mono select-text" />
            <div className="mt-3 flex justify-end gap-2">
              <button type="button" className="rounded px-3 py-1.5 hover:bg-zinc-800" onClick={() => setDdl(null)}>Close</button>
              <button type="button" className="rounded bg-sky-600 px-3 py-1.5 font-medium text-white"
                onClick={() => { openScript(ddl.target, `DDL ${ddl.title}`, ddl.sql, true); setDdl(null); }}>Open in Console</button>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
