import { describe, expect, it } from 'vitest';
import { buildPreviewTableSql, formatQualifiedObject, quoteIdentifier } from '../utils/sqlFormatting';

describe('sqlFormatting', () => {
  it('quotes and escapes identifiers per dialect', () => {
    expect(quoteIdentifier('SqlServer', 'my]table')).toBe('[my]]table]');
    expect(quoteIdentifier('MySql', 'my`table')).toBe('`my``table`');
    expect(quoteIdentifier('Postgres', 'my"table')).toBe('"my""table"');
    expect(quoteIdentifier('Firebird', 'ORDERS')).toBe('"ORDERS"');
  });

  it('qualifies schema for multi-schema engines and omits for SQLite/Firebird', () => {
    expect(formatQualifiedObject('Postgres', 'reporting', 'orders')).toBe('"reporting"."orders"');
    expect(formatQualifiedObject('SqlServer', 'sales', 'orders')).toBe('[sales].[orders]');
    expect(formatQualifiedObject('MySql', 'shop', 'orders')).toBe('`shop`.`orders`');
    expect(formatQualifiedObject('Sqlite', 'main', 'orders')).toBe('"orders"');
    expect(formatQualifiedObject('Firebird', 'default', 'ORDERS')).toBe('"ORDERS"');
  });

  it('builds dialect-accurate preview SQL without hardcoded LIMIT so server paging works across all pages', () => {
    expect(buildPreviewTableSql('Postgres', 'reporting', 'orders')).toBe(
      'SELECT * FROM "reporting"."orders";'
    );
    expect(buildPreviewTableSql('SqlServer', 'dbo', 'customers')).toBe(
      'SELECT * FROM [dbo].[customers];'
    );
    expect(buildPreviewTableSql('MySql', 'budget', 'payment')).toBe(
      'SELECT * FROM `budget`.`payment`;'
    );
    expect(buildPreviewTableSql('Firebird', 'default', 'CUSTOMERS')).toBe(
      'SELECT * FROM "CUSTOMERS";'
    );
  });
});
