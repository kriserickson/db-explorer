import { describe, expect, it } from 'vitest';
import type { ResultColumnInfo } from '../api/types';
import { formatAsCsv, formatAsJson, formatAsSqlInserts } from '../utils/gridExport';

const makeCol = (ordinal: number, name: string, dataTypeName: string): ResultColumnInfo => ({
  ordinal,
  name,
  dataTypeName,
  isKey: ordinal === 0,
  isUnique: ordinal === 0,
  isReadOnly: false,
  isAutoIncrement: false,
  allowDbNull: true,
});

describe('gridExport', () => {
  const cols = [makeCol(0, 'id', 'int4'), makeCol(1, 'name', 'text'), makeCol(2, 'active', 'boolean')];
  const rows = [
    [1, 'Ada, "Countess"', true],
    [2, null, false],
  ];

  it('escapes CSV fields properly', () => {
    const csv = formatAsCsv(cols, rows);
    expect(csv).toBe('id,name,active\r\n1,"Ada, ""Countess""",true\r\n2,,false');
  });

  it('formats JSON array of row objects', () => {
    const parsed = JSON.parse(formatAsJson(cols, rows));
    expect(parsed).toEqual([
      { id: 1, name: 'Ada, "Countess"', active: true },
      { id: 2, name: null, active: false },
    ]);
  });

  it('formats dialect- and schema-aware SQL INSERTs', () => {
    expect(formatAsSqlInserts('Postgres', 'sales', 'customers', cols, [rows[0]])).toBe(
      'INSERT INTO "sales"."customers" ("id", "name", "active") VALUES (1, \'Ada, "Countess"\', TRUE);'
    );
    expect(formatAsSqlInserts('MySql', 'sales', 'customers', cols, [rows[1]])).toBe(
      'INSERT INTO `sales`.`customers` (`id`, `name`, `active`) VALUES (2, NULL, FALSE);'
    );
    expect(formatAsSqlInserts('SqlServer', 'dbo', 'customers', cols, [rows[0]])).toBe(
      'INSERT INTO [dbo].[customers] ([id], [name], [active]) VALUES (1, \'Ada, "Countess"\', 1);'
    );
  });
});
