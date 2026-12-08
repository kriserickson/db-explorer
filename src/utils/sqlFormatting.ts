import type { DatabaseKind } from '../api/types';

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
  if (kind === 'SqlServer') {
    return `SELECT TOP 100 * FROM ${target};`;
  }
  if (kind === 'Firebird') {
    return `SELECT FIRST 100 * FROM ${target};`;
  }
  return `SELECT * FROM ${target} LIMIT 100;`;
}
