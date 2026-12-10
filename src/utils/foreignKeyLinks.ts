import type { DatabaseKind, ResultColumnInfo, ResultFilter, SchemaTableInfo } from '../api/types';

export interface ForeignKeyLink {
  name: string;
  direction: 'outgoing' | 'incoming';
  schema: string;
  table: string;
  pairs: { ordinal: number; sourceColumn: string; referencedColumn: string }[];
}

export function formatServerFilterValue(value: unknown, kind: DatabaseKind): string | null {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return null;
  if (
    (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) ||
    (typeof value === 'string' && value.length > 2048)
  ) {
    return null;
  }
  if (typeof value === 'boolean') {
    return kind === 'Postgres' ? String(value) : kind === 'Firebird' ? String(value).toUpperCase() : value ? '1' : '0';
  }
  return String(value);
}

export function cellToServerFilter(
  column: ResultColumnInfo,
  value: unknown,
  kind: DatabaseKind
): ResultFilter | null {
  if (/binary|blob|bytea/i.test(column.dataTypeName)) return null;
  if (value === null || value === undefined) {
    return { column: column.name, operator: 'is-null' };
  }
  const text = formatServerFilterValue(value, kind);
  if (text === null) return null;
  return { column: column.name, operator: 'equals', value: text };
}

function sameIdent(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? '').toLowerCase() === (b ?? '').toLowerCase();
}

function resolveTable(
  tables: SchemaTableInfo[],
  tableName: string | null | undefined,
  schemaName: string | null | undefined
): SchemaTableInfo | undefined {
  if (!tableName) return undefined;
  const exact = tables.filter(
    (table) => table.name === tableName && (!schemaName || table.schema === schemaName)
  );
  if (exact.length === 1) return exact[0];
  const ci = tables.filter(
    (table) => sameIdent(table.name, tableName) && (!schemaName || sameIdent(table.schema, schemaName))
  );
  return ci.length === 1 ? ci[0] : undefined;
}

export function foreignKeyLinks(
  columns: ResultColumnInfo[],
  tables: SchemaTableInfo[],
  fallback?: { schema?: string | null; table?: string | null }
): Map<number, ForeignKeyLink[]> {
  const projected = columns.map((column) => {
    const name = column.baseTableName || fallback?.table;
    const schema = column.baseSchemaName || fallback?.schema;
    const source = resolveTable(tables, name, schema);
    return { column, source, name: column.baseColumnName || column.name };
  });
  const byOrdinal = new Map<number, ForeignKeyLink[]>();
  const addLink = (ordinal: number, link: ForeignKeyLink) => {
    const links = byOrdinal.get(ordinal) ?? [];
    const dedupeKey = `${link.direction}:${link.name}:${link.schema}.${link.table}`;
    if (!links.some((existing) => `${existing.direction}:${existing.name}:${existing.schema}.${existing.table}` === dedupeKey)) {
      links.push(link);
      byOrdinal.set(ordinal, links);
    }
  };

  // 1. Outgoing foreign keys: current row's table references a parent table (e.g. orders.customer_id -> customers.id)
  for (const item of projected) {
    if (!item.source) continue;
    const groups = new Map<string, typeof item.source.foreignKeys>();
    for (const key of item.source.foreignKeys) {
      const identity = JSON.stringify([key.name, key.referencedSchema, key.referencedTable]);
      groups.set(identity, [...(groups.get(identity) ?? []), key]);
    }
    for (const keys of groups.values()) {
      if (!keys.some((key) => sameIdent(key.columnName, item.name))) continue;
      const pairs = keys.map((key) => {
        const local = projected.find((col) => col.source === item.source && sameIdent(col.name, key.columnName));
        if (!local || /binary|blob|bytea/i.test(local.column.dataTypeName)) return null;
        return {
          ordinal: local.column.ordinal,
          sourceColumn: local.name,
          referencedColumn: key.referencedColumn,
        };
      });
      if (pairs.some((part) => part === null) || pairs.length > 8) continue;
      const key = keys[0];
      addLink(item.column.ordinal, {
        name: key.name,
        direction: 'outgoing',
        schema: key.referencedSchema,
        table: key.referencedTable,
        pairs: pairs.filter((part): part is NonNullable<typeof part> => part !== null),
      });
    }
  }

  // 2. Incoming foreign keys: child tables reference the current row's table (e.g. customers.id <- orders.customer_id)
  const distinctSources = new Set(projected.map((item) => item.source).filter((t): t is SchemaTableInfo => Boolean(t)));
  for (const childTable of tables) {
    if (!childTable.foreignKeys.length) continue;
    const groups = new Map<string, typeof childTable.foreignKeys>();
    for (const key of childTable.foreignKeys) {
      const identity = JSON.stringify([key.name, key.referencedSchema, key.referencedTable]);
      groups.set(identity, [...(groups.get(identity) ?? []), key]);
    }
    for (const keys of groups.values()) {
      const first = keys[0];
      const matchedSource = Array.from(distinctSources).find(
        (source) =>
          sameIdent(source.name, first.referencedTable) &&
          (!first.referencedSchema || sameIdent(source.schema, first.referencedSchema))
      );
      if (!matchedSource) continue;

      const pairs = keys.map((key) => {
        const local = projected.find(
          (col) => col.source === matchedSource && sameIdent(col.name, key.referencedColumn)
        );
        if (!local || /binary|blob|bytea/i.test(local.column.dataTypeName)) return null;
        return {
          ordinal: local.column.ordinal,
          sourceColumn: local.name,
          referencedColumn: key.columnName,
        };
      });
      if (pairs.some((part) => part === null) || pairs.length > 8) continue;
      const validPairs = pairs.filter((part): part is NonNullable<typeof part> => part !== null);
      const link: ForeignKeyLink = {
        name: first.name,
        direction: 'incoming',
        schema: childTable.schema,
        table: childTable.name,
        pairs: validPairs,
      };
      for (const pair of validPairs) {
        addLink(pair.ordinal, link);
      }
    }
  }

  return byOrdinal;
}

export function relatedRowFilters(
  link: ForeignKeyLink,
  row: (unknown | null)[],
  kind: DatabaseKind
): ResultFilter[] | null {
  const filters: ResultFilter[] = [];
  for (const pair of link.pairs) {
    const text = formatServerFilterValue(row[pair.ordinal], kind);
    if (text === null) return null;
    filters.push({ column: pair.referencedColumn, operator: 'equals', value: text });
  }
  return filters;
}
