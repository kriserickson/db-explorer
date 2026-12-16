import { describe, expect, it } from 'vitest';
import {
  formatTemporalValue,
  getTemporalColumnKind,
  isStringLikeType,
  parseTemporalValue,
  parseTypedCellValue,
} from '../utils/cellValueParser';

describe('cellValueParser', () => {
  it('parses and validates integers', () => {
    expect(parseTypedCellValue('42', 'int4')).toEqual({ ok: true, value: 42 });
    expect(parseTypedCellValue('-7', 'BIGINT')).toEqual({ ok: true, value: -7 });
    expect(parseTypedCellValue('not-a-number', 'INTEGER').ok).toBe(false);
    expect(parseTypedCellValue('3.14', 'int').ok).toBe(false);
  });

  it('parses and validates floating/decimal numbers', () => {
    expect(parseTypedCellValue('19.95', 'numeric(10,2)')).toEqual({ ok: true, value: 19.95 });
    expect(parseTypedCellValue('', 'decimal').ok).toBe(false);
    expect(parseTypedCellValue('abc', 'float8').ok).toBe(false);
  });

  it('parses and validates booleans', () => {
    expect(parseTypedCellValue('true', 'boolean')).toEqual({ ok: true, value: true });
    expect(parseTypedCellValue('0', 'bit')).toEqual({ ok: true, value: false });
    expect(parseTypedCellValue('maybe', 'bool').ok).toBe(false);
  });

  it('preserves empty string on text types and flags string-like types correctly', () => {
    expect(parseTypedCellValue('', 'varchar(50)')).toEqual({ ok: true, value: '' });
    expect(isStringLikeType('varchar(50)')).toBe(true);
    expect(isStringLikeType('int4')).toBe(false);
    expect(isStringLikeType('boolean')).toBe(false);
  });

  it('detects, parses, and formats date, datetime, and time columns', () => {
    expect(getTemporalColumnKind('DATE')).toBe('date');
    expect(getTemporalColumnKind('DATETIME')).toBe('datetime');
    expect(getTemporalColumnKind('timestamp(6) without time zone')).toBe('datetime');
    expect(getTemporalColumnKind('TIME')).toBe('time');
    expect(getTemporalColumnKind('VARCHAR(255)')).toBeNull();

    const parsed = parseTemporalValue('2022-06-04T03:00:00.0000000');
    expect(parsed).toMatchObject({ year: 2022, month: 6, day: 4, hours: 3, minutes: 0, seconds: 0, fraction: '' });
    expect(formatTemporalValue(parsed!, 'datetime')).toBe('2022-06-04 03:00:00');
    expect(formatTemporalValue(parsed!, 'date')).toBe('2022-06-04');
    expect(formatTemporalValue(parsed!, 'time')).toBe('03:00:00');
  });

  it('validates and compacts JSON and JSONB columns without extra spacing', () => {
    const pretty = '{\n  "name": "Ada",\n  "tags": [\n    "sql",\n    "json"\n  ]\n}';
    expect(parseTypedCellValue(pretty, 'jsonb')).toEqual({
      ok: true,
      value: '{"name":"Ada","tags":["sql","json"]}',
    });
    expect(parseTypedCellValue('  [ 1 , 2 , 3 ]  ', 'JSON')).toEqual({
      ok: true,
      value: '[1,2,3]',
    });
    expect(parseTypedCellValue('{\n  "accountId": 9007199254740993\n}', 'jsonb')).toEqual({
      ok: true,
      value: '{"accountId":9007199254740993}',
    });
    expect(parseTypedCellValue('{invalid}', 'json').ok).toBe(false);
    expect(isStringLikeType('json')).toBe(false);
    expect(isStringLikeType('jsonb')).toBe(false);
  });
});
