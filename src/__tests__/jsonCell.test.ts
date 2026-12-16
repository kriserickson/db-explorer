import { describe, expect, it } from 'vitest';
import {
  compactJsonForSave,
  formatByteSize,
  formatJsonForView,
  formatJsonPath,
  isJsonCell,
  isJsonColumnType,
  isJsonTextValue,
  parseJsonText,
  summarizeJsonValue,
} from '../utils/jsonCell';

describe('jsonCell utilities', () => {
  it('detects JSON and JSONB column types across dialects', () => {
    expect(isJsonColumnType('json')).toBe(true);
    expect(isJsonColumnType('JSON')).toBe(true);
    expect(isJsonColumnType('jsonb')).toBe(true);
    expect(isJsonColumnType('JSONB')).toBe(true);
    expect(isJsonColumnType('  json  ')).toBe(true);
    expect(isJsonColumnType('varchar(255)')).toBe(false);
    expect(isJsonColumnType('text')).toBe(false);
    expect(isJsonColumnType('json_array')).toBe(false);
  });

  it('detects JSON object/array payloads stored inside text columns', () => {
    expect(isJsonTextValue('{"a":1,"b":[true,null]}')).toBe(true);
    expect(isJsonTextValue('  [1, 2, 3]  ')).toBe(true);
    expect(isJsonTextValue('{}')).toBe(true);
    expect(isJsonTextValue('[]')).toBe(true);

    // Primitives and invalid strings in TEXT columns should not be treated as JSON documents
    expect(isJsonTextValue('123')).toBe(false);
    expect(isJsonTextValue('true')).toBe(false);
    expect(isJsonTextValue('"plain"')).toBe(false);
    expect(isJsonTextValue('{not valid json}')).toBe(false);
    expect(isJsonTextValue('hello world')).toBe(false);
    expect(isJsonTextValue(null)).toBe(false);
    expect(isJsonTextValue(42)).toBe(false);

    expect(isJsonCell('TEXT', '{"nested":{"ok":true}}')).toBe(true);
    expect(isJsonCell('TEXT', 'plain text')).toBe(false);
    expect(isJsonCell('JSONB', null)).toBe(true);
    expect(isJsonCell('JSON', '42')).toBe(true);
  });

  it('pretty prints JSON when viewing and compacts without extra spacing when saving', () => {
    const compactInput = '{"user":{"name":"Ada","roles":["admin","editor"]},"active":true,"note":"keep  inner   spaces"}';
    const view = formatJsonForView(compactInput);
    expect(view.isValid).toBe(true);
    expect(view.text).toBe(
      [
        '{',
        '  "user": {',
        '    "name": "Ada",',
        '    "roles": [',
        '      "admin",',
        '      "editor"',
        '    ]',
        '  },',
        '  "active": true,',
        '  "note": "keep  inner   spaces"',
        '}',
      ].join('\n')
    );

    const saved = compactJsonForSave(view.text);
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(saved.value).toBe(compactInput);
      expect(saved.value).not.toContain('\n');
      expect(saved.value).toContain('keep  inner   spaces');
    }
  });

  it('reports syntax errors cleanly without throwing on malformed JSON', () => {
    const malformed = '{\n  "a": 1,\n  "b": \n}';
    const view = formatJsonForView(malformed);
    expect(view.isValid).toBe(false);
    expect(view.text).toBe(malformed);
    expect(view.error).toBeTruthy();

    const parsed = parseJsonText(malformed);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.length).toBeGreaterThan(0);
    }

    const saved = compactJsonForSave(malformed);
    expect(saved.ok).toBe(false);
  });

  it('summarizes values, formats JSON paths, and computes byte sizes', () => {
    expect(summarizeJsonValue({ a: 1, b: 2 })).toBe('Object · 2 keys');
    expect(summarizeJsonValue({ a: 1 })).toBe('Object · 1 key');
    expect(summarizeJsonValue([1, 2, 3])).toBe('Array · 3 items');
    expect(summarizeJsonValue([1])).toBe('Array · 1 item');
    expect(summarizeJsonValue(null)).toBe('null');
    expect(summarizeJsonValue(true)).toBe('Boolean');
    expect(summarizeJsonValue(99)).toBe('Number');

    expect(formatJsonPath([])).toBe('$');
    expect(formatJsonPath(['user', 'items', 0, 'first name'])).toBe('$.user.items[0]["first name"]');

    expect(formatByteSize('{"a":1}')).toBe('7 B');
    expect(formatByteSize('a'.repeat(2048))).toBe('2.0 KB');
  });

  it('preserves numeric precision and exact numeric literals across pretty-printing, AST, and compaction', () => {
    const raw = '{"accountId":9007199254740993,"label":"initial","price":12.30,"tiny":1e-20,"neg":-0}';
    const viewed = formatJsonForView(raw);
    expect(viewed.isValid).toBe(true);
    expect(viewed.text).toContain('"accountId": 9007199254740993');
    expect(viewed.text).toContain('"price": 12.30');
    expect(viewed.text).toContain('"tiny": 1e-20');
    expect(viewed.text).toContain('"neg": -0');

    // Simulate editing only the label while leaving the 64-bit integer untouched
    const edited = viewed.text.replace('"initial"', '"updated"');
    const saved = compactJsonForSave(edited);
    expect(saved.ok).toBe(true);
    if (saved.ok) {
      expect(saved.value).toBe('{"accountId":9007199254740993,"label":"updated","price":12.30,"tiny":1e-20,"neg":-0}');
      expect(saved.ast.kind).toBe('object');
      if (saved.ast.kind === 'object') {
        expect(saved.ast.entries[0]).toMatchObject({ key: 'accountId', value: { kind: 'number', raw: '9007199254740993' } });
      }
    }
  });
});
