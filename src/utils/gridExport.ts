import type { DatabaseKind, ResultColumnInfo } from '../api/types';
import { formatQualifiedObject, quoteIdentifier } from './sqlFormatting';

function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatAsCsv(columns: ResultColumnInfo[], rows: (unknown | null)[][]): string {
  const header = columns.map((c) => escapeCsvCell(c.name)).join(',');
  const lines = rows.map((row) => columns.map((c) => escapeCsvCell(row[c.ordinal])).join(','));
  return [header, ...lines].join('\r\n');
}

export function formatAsJson(columns: ResultColumnInfo[], rows: (unknown | null)[][]): string {
  const objects = rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (const c of columns) {
      obj[c.name] = row[c.ordinal] ?? null;
    }
    return obj;
  });
  return JSON.stringify(objects, null, 2);
}

function sqlLiteral(val: unknown, kind: DatabaseKind): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'boolean') {
    if (kind === 'Postgres' || kind === 'Firebird' || kind === 'MySql') {
      return val ? 'TRUE' : 'FALSE';
    }
    return val ? '1' : '0';
  }
  return `'${String(val).replace(/'/g, "''")}'`;
}

export function formatAsSqlInserts(
  kind: DatabaseKind,
  schema: string | null | undefined,
  tableName: string,
  columns: ResultColumnInfo[],
  rows: (unknown | null)[][]
): string {
  const targetSql = formatQualifiedObject(kind, schema, tableName || 'results');
  const colList = columns.map((c) => quoteIdentifier(kind, c.name)).join(', ');
  return rows
    .map((row) => {
      const vals = columns.map((c) => sqlLiteral(row[c.ordinal], kind)).join(', ');
      return `INSERT INTO ${targetSql} (${colList}) VALUES (${vals});`;
    })
    .join('\n');
}

export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
