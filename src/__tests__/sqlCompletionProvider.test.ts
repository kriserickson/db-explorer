import { describe, expect, it } from 'vitest';
import type { SchemaTableInfo } from '../api/types';
import { extractAliases, getForeignKeyJoinSuggestions } from '../utils/sqlCompletionProvider';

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

describe('sqlCompletionProvider.getForeignKeyJoinSuggestions', () => {
  const tables: SchemaTableInfo[] = [
    {
      schema: 'main',
      name: 'customers',
      objectType: 'TABLE',
      columns: [{ name: 'id', dataType: 'INTEGER', isNullable: false, isPrimaryKey: true, isAutoIncrement: true }],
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
        { name: 'acct_code', dataType: 'INTEGER', isNullable: false, isPrimaryKey: false, isAutoIncrement: false },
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
          columnName: 'acct_code',
          referencedSchema: 'main',
          referencedTable: 'accounts',
          referencedColumn: 'code',
        },
      ],
    },
  ];

  it('suggests JOIN ... ON for outgoing foreign keys using active table alias', () => {
    const items = getForeignKeyJoinSuggestions('SELECT * FROM orders o JOIN ', tables, 'Sqlite');
    expect(items.map((i) => i.insertText)).toContain('customers ON o.customer_id = customers.id');
  });

  it('suggests JOIN ... ON for incoming foreign keys from parent table', () => {
    const items = getForeignKeyJoinSuggestions('SELECT * FROM customers c LEFT JOIN ', tables, 'Sqlite');
    expect(items.map((i) => i.insertText)).toContain('orders ON orders.customer_id = c.id');
  });

  it('suggests ON condition using both table aliases and composite foreign keys', () => {
    const single = getForeignKeyJoinSuggestions('SELECT * FROM orders o JOIN customers c ON ', tables, 'Sqlite');
    expect(single.map((i) => i.insertText)).toContain('o.customer_id = c.id');

    const composite = getForeignKeyJoinSuggestions('SELECT * FROM invoices i JOIN accounts a ON ', tables, 'Sqlite');
    expect(composite.map((i) => i.insertText)).toContain('i.region = a.region AND i.acct_code = a.code');
  });

  it('scopes FK suggestions to the current statement and ignores comments and string literals', () => {
    const multiStmt = getForeignKeyJoinSuggestions(
      'SELECT * FROM orders o;\nSELECT * FROM accounts a JOIN ',
      tables,
      'Sqlite'
    );
    expect(multiStmt.map((i) => i.insertText)).not.toContain('customers ON o.customer_id = customers.id');
    expect(multiStmt.map((i) => i.insertText)).toContain('invoices ON invoices.region = a.region AND invoices.acct_code = a.code');

    const withCommentAndString = getForeignKeyJoinSuggestions(
      "-- FROM orders o\nSELECT 'FROM orders o' FROM accounts a JOIN ",
      tables,
      'Sqlite'
    );
    expect(withCommentAndString.map((i) => i.insertText)).not.toContain('customers ON o.customer_id = customers.id');
  });

  it('quotes mixed-case PostgreSQL identifiers while preserving alias spelling', () => {
    const pgTables: SchemaTableInfo[] = [
      {
        schema: 'public',
        name: 'Customer',
        objectType: 'TABLE',
        columns: [{ name: 'Id', dataType: 'integer', isNullable: false, isPrimaryKey: true, isAutoIncrement: true }],
        foreignKeys: [],
      },
      {
        schema: 'public',
        name: 'orders',
        objectType: 'TABLE',
        columns: [
          { name: 'id', dataType: 'integer', isNullable: false, isPrimaryKey: true, isAutoIncrement: true },
          { name: 'customer_id', dataType: 'integer', isNullable: false, isPrimaryKey: false, isAutoIncrement: false },
        ],
        foreignKeys: [
          {
            name: 'fk_orders_customer',
            columnName: 'customer_id',
            referencedSchema: 'public',
            referencedTable: 'Customer',
            referencedColumn: 'Id',
          },
        ],
      },
    ];

    const afterJoin = getForeignKeyJoinSuggestions('SELECT * FROM orders o JOIN ', pgTables, 'Postgres');
    expect(afterJoin.map((i) => i.insertText)).toContain('"Customer" ON o.customer_id = "Customer"."Id"');

    const afterOn = getForeignKeyJoinSuggestions('SELECT * FROM orders o JOIN "Customer" c ON ', pgTables, 'Postgres');
    expect(afterOn.map((i) => i.insertText)).toContain('o.customer_id = c."Id"');
  });
});
