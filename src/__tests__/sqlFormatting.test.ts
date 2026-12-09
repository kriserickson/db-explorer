import { describe, expect, it } from 'vitest';
import {
  buildPreviewTableSql,
  formatQualifiedObject,
  formatSqlQuery,
  formatSqlQueryWithResult,
  quoteIdentifier,
} from '../utils/sqlFormatting';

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

  it('cleanly formats SQL across dialects', () => {
    const formattedMySql = formatSqlQuery(
      'select id,store,amount from `budget`.`payment` where amount>1000 order by amount desc;',
      'MySql'
    );
    expect(formattedMySql).toContain('SELECT');
    expect(formattedMySql).toContain('FROM');
    expect(formattedMySql).toContain('WHERE');
    expect(formattedMySql).toContain('ORDER BY');
    expect(formattedMySql.split('\n').length).toBeGreaterThan(3);

    const formattedTSql = formatSqlQuery('select top 10 [id],[name] from [dbo].[users] where active=1', 'SqlServer');
    expect(formattedTSql).toContain('SELECT');
    expect(formattedTSql).toContain('TOP 10');
  });

  it('leaves PostgreSQL newline-separated string literals and Firebird q-quoting intact and reports unsupported', () => {
    const pgSql = "SELECT 'foo'\n'bar';";
    const pgRes = formatSqlQueryWithResult(pgSql, 'Postgres');
    expect(pgRes.formatted).toBe(pgSql);
    expect(pgRes.changed).toBe(false);
    expect(pgRes.unsupportedReason).toMatch(/newline-separated string literals/i);

    const fbSql = "SELECT q'{hello}' FROM RDB$DATABASE;";
    const fbRes = formatSqlQueryWithResult(fbSql, 'Firebird');
    expect(fbRes.formatted).toBe(fbSql);
    expect(fbRes.changed).toBe(false);
    expect(fbRes.unsupportedReason).toMatch(/q'\.\.\.'/i);
  });
});
