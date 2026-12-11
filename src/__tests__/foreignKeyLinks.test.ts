import { describe, expect, it } from 'vitest';
import type { ResultColumnInfo, SchemaTableInfo } from '../api/types';
import { cellToServerFilter, foreignKeyLinks, relatedRowFilters } from '../utils/foreignKeyLinks';

const tables: SchemaTableInfo[] = [
  {
    schema: 'main',
    name: 'customers',
    objectType: 'TABLE',
    columns: [
      { name: 'id', dataType: 'INTEGER', isNullable: false, isPrimaryKey: true, isAutoIncrement: true },
      { name: 'name', dataType: 'TEXT', isNullable: false, isPrimaryKey: false, isAutoIncrement: false },
    ],
    foreignKeys: [],
  },
  {
    schema: 'main',
    name: 'orders',
    objectType: 'TABLE',
    columns: [
      { name: 'id', dataType: 'INTEGER', isNullable: false, isPrimaryKey: true, isAutoIncrement: true },
      { name: 'customer_id', dataType: 'INTEGER', isNullable: false, isPrimaryKey: false, isAutoIncrement: false },
    ],
    foreignKeys: [
      {
        name: 'fk_orders_customer',
        columnName: 'customer_id',
        referencedSchema: 'main',
        referencedTable: 'customers',
        referencedColumn: 'id',
      },
    ],
  },
  {
    schema: 'main',
    name: 'accounts',
    objectType: 'TABLE',
    columns: [
      { name: 'region', dataType: 'TEXT', isNullable: false, isPrimaryKey: true, isAutoIncrement: false },
      { name: 'code', dataType: 'INTEGER', isNullable: false, isPrimaryKey: true, isAutoIncrement: false },
    ],
    foreignKeys: [],
  },
  {
    schema: 'main',
    name: 'invoices',
    objectType: 'TABLE',
    columns: [
      { name: 'id', dataType: 'INTEGER', isNullable: false, isPrimaryKey: true, isAutoIncrement: true },
      { name: 'region', dataType: 'TEXT', isNullable: false, isPrimaryKey: false, isAutoIncrement: false },
      { name: 'code', dataType: 'INTEGER', isNullable: false, isPrimaryKey: false, isAutoIncrement: false },
    ],
    foreignKeys: [
      {
        name: 'fk_inv_acct',
        columnName: 'region',
        referencedSchema: 'main',
        referencedTable: 'accounts',
        referencedColumn: 'region',
      },
      {
        name: 'fk_inv_acct',
        columnName: 'code',
        referencedSchema: 'main',
        referencedTable: 'accounts',
        referencedColumn: 'code',
      },
    ],
  },
];

describe('foreignKeyLinks', () => {
  it('resolves outgoing parent links from child table rows', () => {
    const columns: ResultColumnInfo[] = [
      { ordinal: 0, name: 'id', dataTypeName: 'INTEGER', baseSchemaName: 'main', baseTableName: 'orders', baseColumnName: 'id', isKey: true, isUnique: true, isReadOnly: false, isAutoIncrement: true, allowDbNull: false },
      { ordinal: 1, name: 'customer_id', dataTypeName: 'INTEGER', baseSchemaName: 'main', baseTableName: 'orders', baseColumnName: 'customer_id', isKey: false, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: false },
    ];
    const links = foreignKeyLinks(columns, tables);
    const col1Links = links.get(1) ?? [];
    expect(col1Links).toHaveLength(1);
    expect(col1Links[0].direction).toBe('outgoing');
    expect(col1Links[0].table).toBe('customers');
    expect(col1Links[0].unambiguousInRow).toBe(true);
    expect(relatedRowFilters(col1Links[0], [10, 42], 'Sqlite')).toEqual([
      { column: 'id', operator: 'equals', value: '42', valueType: 'number' },
    ]);
  });

  it('resolves incoming child links from parent table rows', () => {
    const columns: ResultColumnInfo[] = [
      { ordinal: 0, name: 'id', dataTypeName: 'INTEGER', baseSchemaName: 'main', baseTableName: 'customers', baseColumnName: 'id', isKey: true, isUnique: true, isReadOnly: false, isAutoIncrement: true, allowDbNull: false },
      { ordinal: 1, name: 'name', dataTypeName: 'TEXT', baseSchemaName: 'main', baseTableName: 'customers', baseColumnName: 'name', isKey: false, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: false },
    ];
    const links = foreignKeyLinks(columns, tables);
    const col0Links = links.get(0) ?? [];
    expect(col0Links).toHaveLength(1);
    expect(col0Links[0].direction).toBe('incoming');
    expect(col0Links[0].table).toBe('orders');
    expect(col0Links[0].unambiguousInRow).toBe(true);
    expect(relatedRowFilters(col0Links[0], [42, 'Ada'], 'Sqlite')).toEqual([
      { column: 'customer_id', operator: 'equals', value: '42', valueType: 'number' },
    ]);
  });

  it('binds each self-join projection to its own ordinal and suppresses ambiguous composite links', () => {
    // Self-join projecting two customer IDs: each cell gets its own incoming link bound to its own ordinal
    const selfJoinCols: ResultColumnInfo[] = [
      { ordinal: 0, name: 'id1', dataTypeName: 'INTEGER', baseSchemaName: 'main', baseTableName: 'customers', baseColumnName: 'id', isKey: true, isUnique: true, isReadOnly: false, isAutoIncrement: true, allowDbNull: false },
      { ordinal: 1, name: 'id2', dataTypeName: 'INTEGER', baseSchemaName: 'main', baseTableName: 'customers', baseColumnName: 'id', isKey: true, isUnique: true, isReadOnly: false, isAutoIncrement: true, allowDbNull: false },
    ];
    const links = foreignKeyLinks(selfJoinCols, tables);
    const first = links.get(0) ?? [];
    const second = links.get(1) ?? [];
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0].unambiguousInRow).toBe(false);
    expect(second[0].unambiguousInRow).toBe(false);
    expect(relatedRowFilters(first[0], [1, 2], 'Sqlite')).toEqual([
      { column: 'customer_id', operator: 'equals', value: '1', valueType: 'number' },
    ]);
    expect(relatedRowFilters(second[0], [1, 2], 'Sqlite')).toEqual([
      { column: 'customer_id', operator: 'equals', value: '2', valueType: 'number' },
    ]);

    // Ambiguous composite self-join projecting accounts twice: composite incoming link is suppressed
    const ambiguousComposite: ResultColumnInfo[] = [
      { ordinal: 0, name: 'r1', dataTypeName: 'TEXT', baseSchemaName: 'main', baseTableName: 'accounts', baseColumnName: 'region', isKey: true, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: false },
      { ordinal: 1, name: 'c1', dataTypeName: 'INTEGER', baseSchemaName: 'main', baseTableName: 'accounts', baseColumnName: 'code', isKey: true, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: false },
      { ordinal: 2, name: 'r2', dataTypeName: 'TEXT', baseSchemaName: 'main', baseTableName: 'accounts', baseColumnName: 'region', isKey: true, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: false },
      { ordinal: 3, name: 'c2', dataTypeName: 'INTEGER', baseSchemaName: 'main', baseTableName: 'accounts', baseColumnName: 'code', isKey: true, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: false },
    ];
    const compositeLinks = foreignKeyLinks(ambiguousComposite, tables);
    expect(compositeLinks.size).toBe(0);
  });

  it('builds server filters from cell values including numeric valueType, NULL, and dialect booleans', () => {
    const textCol: ResultColumnInfo = {
      ordinal: 0, name: 'status', dataTypeName: 'TEXT', isKey: false, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: true,
    };
    const realCol: ResultColumnInfo = {
      ordinal: 1, name: 'amount', dataTypeName: 'REAL', isKey: false, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: false,
    };
    const boolCol: ResultColumnInfo = {
      ordinal: 2, name: 'active', dataTypeName: 'BOOLEAN', isKey: false, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: false,
    };
    const blobCol: ResultColumnInfo = {
      ordinal: 3, name: 'payload', dataTypeName: 'BLOB', isKey: false, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: true,
    };

    expect(cellToServerFilter(textCol, 'shipped', 'Sqlite')).toEqual({ column: 'status', operator: 'equals', value: 'shipped' });
    expect(cellToServerFilter(realCol, 10, 'Sqlite')).toEqual({ column: 'amount', operator: 'equals', value: '10', valueType: 'number' });
    expect(cellToServerFilter(textCol, null, 'Sqlite')).toEqual({ column: 'status', operator: 'is-null' });
    expect(cellToServerFilter(boolCol, true, 'Postgres')).toEqual({ column: 'active', operator: 'equals', value: 'true' });
    expect(cellToServerFilter(boolCol, true, 'Sqlite')).toEqual({ column: 'active', operator: 'equals', value: '1' });
    expect(cellToServerFilter(blobCol, 'abc', 'Sqlite')).toBeNull();
  });
});
