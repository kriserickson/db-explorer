import type { ConnectionConfig, DatabaseKind } from '../api/types';

const MYSQL_SYSTEM_DBS = new Set(['information_schema', 'performance_schema', 'mysql', 'sys']);
const SQLSERVER_SYSTEM_DBS = new Set(['master', 'model', 'msdb', 'tempdb']);
const POSTGRES_SYSTEM_DBS = new Set(['postgres', 'template0', 'template1']);

export function isSystemDatabase(kind: DatabaseKind, dbName: string): boolean {
  const norm = dbName.trim().toLowerCase();
  if (kind === 'MySql') return MYSQL_SYSTEM_DBS.has(norm);
  if (kind === 'SqlServer') return SQLSERVER_SYSTEM_DBS.has(norm);
  if (kind === 'Postgres') return POSTGRES_SYSTEM_DBS.has(norm);
  return false;
}

export function isMultiDatabaseKind(kind: DatabaseKind): boolean {
  return kind === 'SqlServer' || kind === 'Postgres' || kind === 'MySql';
}

/**
 * Filters a server's full database list according to `connection.visibleDatabases`.
 * When `visibleDatabases` is null or undefined, all databases are shown (default).
 */
export function getVisibleDatabases(
  connection: ConnectionConfig,
  allDatabases: string[] | undefined,
  extraIncluded?: string | null
): string[] {
  const fallback = connection.database ? [connection.database] : [];
  const source = allDatabases && allDatabases.length > 0 ? allDatabases : fallback;

  if (connection.visibleDatabases === null || connection.visibleDatabases === undefined) {
    if (extraIncluded && !source.some((d) => d.toLowerCase() === extraIncluded.toLowerCase())) {
      return [...source, extraIncluded];
    }
    return source;
  }

  const allowed = new Set(connection.visibleDatabases.map((d) => d.toLowerCase()));
  const filtered = source.filter((d) => allowed.has(d.toLowerCase()));

  // If server databases haven't loaded yet, still show explicitly selected databases
  if (!allDatabases || allDatabases.length === 0) {
    for (const db of connection.visibleDatabases) {
      if (!filtered.some((d) => d.toLowerCase() === db.toLowerCase())) {
        filtered.push(db);
      }
    }
  }

  if (extraIncluded && !filtered.some((d) => d.toLowerCase() === extraIncluded.toLowerCase())) {
    filtered.push(extraIncluded);
  }

  return filtered;
}
