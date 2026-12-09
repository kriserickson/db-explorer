import { format as formatSqlLib, type SqlLanguage } from 'sql-formatter';
import type { DatabaseKind } from '../api/types';

export function mapKindToFormatterLanguage(kind?: DatabaseKind | null): SqlLanguage {
  switch (kind) {
    case 'MySql':
      return 'mysql';
    case 'Postgres':
      return 'postgresql';
    case 'SqlServer':
      return 'tsql';
    case 'Sqlite':
      return 'sqlite';
    default:
      return 'sql';
  }
}

export function formatSqlQuery(sql: string, kind?: DatabaseKind | null): string {
  if (!sql.trim()) return sql;
  const language = mapKindToFormatterLanguage(kind);
  try {
    return formatSqlLib(sql, {
      language,
      keywordCase: 'upper',
      tabWidth: 2,
      linesBetweenQueries: 2,
    });
  } catch {
    // Fallback to standard SQL dialect if a dialect-specific construct trips the parser
    try {
      return formatSqlLib(sql, {
        language: 'sql',
        keywordCase: 'upper',
        tabWidth: 2,
        linesBetweenQueries: 2,
      });
    } catch {
      return sql;
    }
  }
}

export function quoteIdentifier(kind: DatabaseKind, ident: string): string {
  switch (kind) {
    case 'SqlServer':
      return `[${ident.replace(/\]/g, ']]')}]`;
    case 'MySql':
      return `\`${ident.replace(/`/g, '``')}\``;
    default:
      return `"${ident.replace(/"/g, '""')}"`;
  }
}

export function formatQualifiedObject(kind: DatabaseKind, schema: string | null | undefined, table: string): string {
  const quotedTable = quoteIdentifier(kind, table);
  if (!schema || kind === 'Sqlite' || kind === 'Firebird') {
    return quotedTable;
  }
  return `${quoteIdentifier(kind, schema)}.${quotedTable}`;
}

export function buildPreviewTableSql(kind: DatabaseKind, schema: string | null | undefined, table: string): string {
  const target = formatQualifiedObject(kind, schema, table);
  return `SELECT * FROM ${target};`;
}
