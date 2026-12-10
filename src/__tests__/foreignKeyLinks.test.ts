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
    expect(relatedRowFilters(col1Links[0], [10, 42], 'Sqlite')).toEqual([
      { column: 'id', operator: 'equals', value: '42' },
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
    expect(relatedRowFilters(col0Links[0], [42, 'Ada'], 'Sqlite')).toEqual([
      { column: 'customer_id', operator: 'equals', value: '42' },
    ]);
  });

  it('builds server filters from cell values including NULL and dialect booleans', () => {
    const textCol: ResultColumnInfo = {
      ordinal: 0, name: 'status', dataTypeName: 'TEXT', isKey: false, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: true,
    };
    const boolCol: ResultColumnInfo = {
      ordinal: 1, name: 'active', dataTypeName: 'BOOLEAN', isKey: false, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: false,
    };
    const blobCol: ResultColumnInfo = {
      ordinal: 2, name: 'payload', dataTypeName: 'BLOB', isKey: false, isUnique: false, isReadOnly: false, isAutoIncrement: false, allowDbNull: true,
    };

    expect(cellToServerFilter(textCol, 'shipped', 'Sqlite')).toEqual({ column: 'status', operator: 'equals', value: 'shipped' });
    expect(cellToServerFilter(textCol, null, 'Sqlite')).toEqual({ column: 'status', operator: 'is-null' });
    expect(cellToServerFilter(boolCol, true, 'Postgres')).toEqual({ column: 'active', operator: 'equals', value: 'true' });
    expect(cellToServerFilter(boolCol, true, 'Sqlite')).toEqual({ column: 'active', operator: 'equals', value: '1' });
    expect(cellToServerFilter(blobCol, 'abc', 'Sqlite')).toBeNull();
  });
});
