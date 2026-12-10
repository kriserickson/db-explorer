import type { DatabaseKind, ResultColumnInfo, ResultFilter, SchemaTableInfo } from '../api/types';

interface ForeignKeyLink {
  name: string;
  schema: string;
  table: string;
  pairs: { ordinal: number; referencedColumn: string }[];
}

export function foreignKeyLinks(columns: ResultColumnInfo[], tables: SchemaTableInfo[], fallback?: { schema?: string | null; table?: string | null }) {
  const projected = columns.map((column) => {
    const name = column.baseTableName || fallback?.table;
    const schema = column.baseSchemaName || fallback?.schema;
    const candidates = tables.filter((table) => table.name === name && (!schema || table.schema === schema));
    return { column, source: candidates.length === 1 ? candidates[0] : undefined, name: column.baseColumnName || column.name };
  });
  const byOrdinal = new Map<number, ForeignKeyLink[]>();

  for (const item of projected) {
    if (!item.source) continue;
    const groups = new Map<string, typeof item.source.foreignKeys>();
    for (const key of item.source.foreignKeys) {
      const identity = JSON.stringify([key.name, key.referencedSchema, key.referencedTable]);
      groups.set(identity, [...(groups.get(identity) ?? []), key]);
    }
    for (const keys of groups.values()) {
      if (!keys.some((key) => key.columnName === item.name)) continue;
      const pairs = keys.map((key) => {
        const local = projected.find((column) => column.source === item.source && column.name === key.columnName);
        if (!local || /binary|blob|bytea/i.test(local.column.dataTypeName)) return null;
        return { ordinal: local.column.ordinal, referencedColumn: key.referencedColumn };
      });
      if (pairs.some((part) => part === null) || pairs.length > 8) continue;
      const key = keys[0];
      const links = byOrdinal.get(item.column.ordinal) ?? [];
      links.push({ name: key.name, schema: key.referencedSchema, table: key.referencedTable,
        pairs: pairs.filter((part) => part !== null) });
      byOrdinal.set(item.column.ordinal, links);
    }
  }
  return byOrdinal;
}

export function relatedRowFilters(link: ForeignKeyLink, row: (unknown | null)[], kind: DatabaseKind): ResultFilter[] | null {
  const filters: ResultFilter[] = [];
  for (const pair of link.pairs) {
    const value = row[pair.ordinal];
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return null;
    if ((typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) ||
        (typeof value === 'string' && value.length > 2048)) return null;
    const text = typeof value === 'boolean'
      ? kind === 'Postgres' ? String(value) : kind === 'Firebird' ? String(value).toUpperCase() : value ? '1' : '0'
      : String(value);
    filters.push({ column: pair.referencedColumn, operator: 'equals', value: text });
  }
  return filters;
}
