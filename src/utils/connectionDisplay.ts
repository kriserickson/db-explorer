import type { ConnectionConfig, ConnectionEnvironment, DatabaseKind } from '../api/types';

const DEFAULT_PORTS: Partial<Record<DatabaseKind, number>> = {
  SqlServer: 1433,
  Postgres: 5432,
  MySql: 3306,
  Firebird: 3050,
};

export function formatShortKind(kind: DatabaseKind): string {
  switch (kind) {
    case 'SqlServer':
      return 'SQL Server';
    case 'Postgres':
      return 'Postgres';
    case 'MySql':
      return 'MySQL';
    case 'Sqlite':
      return 'SQLite';
    case 'Firebird':
      return 'Firebird';
  }
}

export interface CompactEnvBadge {
  label: string;
  toneClass: string;
  fullLabel: Exclude<ConnectionEnvironment, 'Unspecified'>;
}

export function formatCompactEnvironment(env?: ConnectionEnvironment): CompactEnvBadge | null {
  switch (env) {
    case 'Production':
      return { label: 'Prod', toneClass: 'text-red-400', fullLabel: 'Production' };
    case 'Staging':
      return { label: 'Stage', toneClass: 'text-amber-400', fullLabel: 'Staging' };
    case 'Development':
      return { label: 'Dev', toneClass: 'text-sky-400', fullLabel: 'Development' };
    case 'Test':
      return { label: 'Test', toneClass: 'text-violet-400', fullLabel: 'Test' };
    default:
      return null;
  }
}

function fileBasename(rawPath: string | null | undefined): string | null {
  const trimmed = rawPath?.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function formatSqlServerAuthShort(conn: ConnectionConfig): string | null {
  if (conn.kind !== 'SqlServer') return null;
  switch (conn.sqlServerAuthMode) {
    case 'WindowsIntegrated':
      return 'Win Auth';
    case 'AzureActiveDirectoryInteractive':
      return 'Entra MFA';
    case 'AzureActiveDirectoryDefault':
      return 'Entra';
    default:
      return conn.username?.trim() || null;
  }
}

/**
 * Produces a concise secondary endpoint label for the 2-line connection tree item
 * (e.g. "kardevsql01/InvoiceReview", "sample-store.sqlite", "Win Auth") without
 * repeating the connection name verbatim.
 */
export function formatConnectionEndpoint(conn: ConnectionConfig): string | null {
  if (conn.kind === 'Sqlite') {
    return fileBasename(conn.filePath ?? conn.database);
  }

  const host = conn.host?.trim() ?? '';
  const port = conn.port ?? null;
  const defaultPort = DEFAULT_PORTS[conn.kind];
  const hostWithPort = host && port && port !== defaultPort ? `${host}:${port}` : host;

  if (conn.kind === 'Firebird') {
    const file = fileBasename(conn.filePath ?? conn.database);
    const isLocal = !host || host.toLowerCase() === 'localhost' || host === '127.0.0.1';
    if (!isLocal && file) return `${hostWithPort}/${file}`;
    return file || hostWithPort || null;
  }

  const db = conn.database?.trim() ?? '';
  const nameLower = conn.name.trim().toLowerCase();
  const hostDuplicatesName = Boolean(host && host.toLowerCase() === nameLower);

  if (hostWithPort && !hostDuplicatesName) {
    return db ? `${hostWithPort}/${db}` : hostWithPort;
  }
  if (db) {
    return db;
  }
  const authOrUser = formatSqlServerAuthShort(conn) ?? conn.username?.trim() ?? null;
  if (authOrUser) {
    return authOrUser;
  }
  return hostWithPort || null;
}

export function formatConnectionTooltip(conn: ConnectionConfig, sshProfileName?: string | null): string {
  const lines: string[] = [`${conn.name} (${formatShortKind(conn.kind)})`];

  const statusParts: string[] = [];
  if (conn.environment && conn.environment !== 'Unspecified') {
    statusParts.push(conn.environment);
  }
  if (conn.readOnly) {
    statusParts.push('Read-only');
  }
  if (statusParts.length > 0) {
    lines.push(statusParts.join(' · '));
  }

  if (conn.kind === 'Sqlite') {
    if (conn.filePath?.trim()) lines.push(`File: ${conn.filePath.trim()}`);
  } else {
    if (conn.host?.trim()) {
      const hostStr = conn.port ? `${conn.host.trim()}:${conn.port}` : conn.host.trim();
      lines.push(`Host: ${hostStr}`);
    }
    if (conn.kind === 'Firebird' && conn.filePath?.trim()) {
      lines.push(`File: ${conn.filePath.trim()}`);
    }
    if (conn.database?.trim()) {
      lines.push(`Database: ${conn.database.trim()}`);
    }
    if (conn.kind === 'SqlServer' && conn.sqlServerAuthMode && conn.sqlServerAuthMode !== 'SqlLogin') {
      const authLabel =
        conn.sqlServerAuthMode === 'WindowsIntegrated'
          ? 'Windows Integrated'
          : conn.sqlServerAuthMode === 'AzureActiveDirectoryInteractive'
            ? 'Microsoft Entra Interactive (MFA)'
            : 'Microsoft Entra Default';
      lines.push(`Auth: ${authLabel}${conn.username?.trim() ? ` (${conn.username.trim()})` : ''}`);
    } else if (conn.username?.trim()) {
      lines.push(`User: ${conn.username.trim()}`);
    }
    if (conn.sshProfileId) {
      lines.push(`SSH Tunnel: ${sshProfileName || 'Configured'}`);
    }
  }

  return lines.join('\n');
}
