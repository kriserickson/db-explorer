import { describe, expect, it } from 'vitest';
import { isStringLikeType, parseTypedCellValue } from '../utils/cellValueParser';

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
});
