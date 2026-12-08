import { describe, expect, it } from 'vitest';
import type { SchemaTableInfo } from '../api/types';
import { extractAliases } from '../utils/sqlCompletionProvider';

describe('sqlCompletionProvider.extractAliases', () => {
  const tables: SchemaTableInfo[] = [
    {
      schema: 'sales',
      name: 'orders',
      objectType: 'TABLE',
      columns: [{ name: 'sales_amount', dataType: 'numeric', isNullable: false, isPrimaryKey: false, isAutoIncrement: false }],
      foreignKeys: [],
    },
    {
      schema: 'public',
      name: 'orders',
      objectType: 'TABLE',
      columns: [{ name: 'public_note', dataType: 'text', isNullable: true, isPrimaryKey: false, isAutoIncrement: false }],
      foreignKeys: [],
    },
  ];

  it('resolves schema-qualified alias to the exact matching schema table', () => {
    const map = extractAliases('SELECT o. FROM sales.orders AS o', tables, 'Postgres');
    expect(map.get('o')?.schema).toBe('sales');
    expect(map.get('o')?.columns[0].name).toBe('sales_amount');
  });

  it('handles quoted schema-qualified identifiers', () => {
    const map = extractAliases('SELECT o. FROM "sales"."orders" o', tables, 'Postgres');
    expect(map.get('o')?.schema).toBe('sales');
  });

  it('prefers default schema when table name is unqualified and ambiguous', () => {
    const map = extractAliases('SELECT o. FROM orders o', tables, 'Postgres');
    expect(map.get('o')?.schema).toBe('public');
  });
});
