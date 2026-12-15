const JSON_COLUMN_TYPE_RE = /^(json|jsonb)$/i;

export type JsonParseResult =
  | { ok: true; value: unknown; pretty: string; minified: string }
  | { ok: false; error: string; line?: number; column?: number };

export type JsonViewFormatResult =
  | { text: string; isValid: true; error: null; parsed: unknown; minified: string }
  | { text: string; isValid: false; error: string; line?: number; column?: number };

export type JsonCompactResult =
  | { ok: true; value: string; parsed: unknown }
  | { ok: false; error: string; line?: number; column?: number };

export function isJsonColumnType(dataTypeName: string): boolean {
  const base = dataTypeName.trim().toLowerCase().split('(')[0].trim();
  return JSON_COLUMN_TYPE_RE.test(base);
}

/**
 * Detects whether a raw cell value from a non-JSON-typed column (e.g. TEXT / NVARCHAR)
 * holds a valid JSON object or array payload.
 */
export function isJsonTextValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length < 2) return false;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) {
    return false;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null;
  } catch {
    return false;
  }
}

export function isJsonCell(dataTypeName: string, value: unknown): boolean {
  return isJsonColumnType(dataTypeName) || isJsonTextValue(value);
}

function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < clamped; i++) {
    if (text[i] === '\n') {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: clamped - lastNewline };
}

function extractJsonErrorLocation(raw: string, message: string): { line?: number; column?: number } {
  const lineColMatch = message.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  if (lineColMatch) {
    return {
      line: Number(lineColMatch[1]),
      column: Number(lineColMatch[2]),
    };
  }
  const posMatch = message.match(/position\s+(\d+)/i);
  if (posMatch) {
    return offsetToLineCol(raw, Number(posMatch[1]));
  }
  return {};
}

export function parseJsonText(raw: string, indent = 2): JsonParseResult {
  try {
    const parsed = JSON.parse(raw);
    return {
      ok: true,
      value: parsed,
      pretty: JSON.stringify(parsed, null, indent),
      minified: JSON.stringify(parsed),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid JSON syntax';
    const loc = extractJsonErrorLocation(raw, message);
    return { ok: false, error: message, ...loc };
  }
}

export function formatJsonForView(raw: string, indent = 2): JsonViewFormatResult {
  const result = parseJsonText(raw, indent);
  if (result.ok) {
    return {
      text: result.pretty,
      isValid: true,
      error: null,
      parsed: result.value,
      minified: result.minified,
    };
  }
  return {
    text: raw,
    isValid: false,
    error: result.error,
    line: result.line,
    column: result.column,
  };
}

export function compactJsonForSave(raw: string): JsonCompactResult {
  const result = parseJsonText(raw);
  if (!result.ok) {
    return { ok: false, error: result.error, line: result.line, column: result.column };
  }
  return { ok: true, value: result.minified, parsed: result.value };
}

export function summarizeJsonValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return `Array · ${value.length} ${value.length === 1 ? 'item' : 'items'}`;
  }
  if (typeof value === 'object') {
    const count = Object.keys(value as Record<string, unknown>).length;
    return `Object · ${count} ${count === 1 ? 'key' : 'keys'}`;
  }
  if (typeof value === 'string') return `String · ${value.length} chars`;
  if (typeof value === 'number') return 'Number';
  if (typeof value === 'boolean') return 'Boolean';
  return typeof value;
}

const SIMPLE_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function formatJsonPath(segments: (string | number)[]): string {
  let path = '$';
  for (const seg of segments) {
    if (typeof seg === 'number') {
      path += `[${seg}]`;
    } else if (SIMPLE_KEY_RE.test(seg)) {
      path += `.${seg}`;
    } else {
      path += `[${JSON.stringify(seg)}]`;
    }
  }
  return path;
}

export function formatByteSize(text: string): string {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
