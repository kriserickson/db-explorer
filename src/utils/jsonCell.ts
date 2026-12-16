const JSON_COLUMN_TYPE_RE = /^(json|jsonb)$/i;

export type JsonAstNode =
  | { kind: 'object'; entries: { key: string; rawKey: string; value: JsonAstNode }[] }
  | { kind: 'array'; items: JsonAstNode[] }
  | { kind: 'string'; value: string; raw: string }
  | { kind: 'number'; raw: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' };

export type JsonParseResult =
  | { ok: true; value: unknown; ast: JsonAstNode; pretty: string; minified: string }
  | { ok: false; error: string; line?: number; column?: number };

export type JsonViewFormatResult =
  | { text: string; isValid: true; error: null; parsed: unknown; ast: JsonAstNode; minified: string }
  | { text: string; isValid: false; error: string; line?: number; column?: number };

export type JsonCompactResult =
  | { ok: true; value: string; parsed: unknown; ast: JsonAstNode }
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

/**
 * Lossless RFC 8259 JSON parser that preserves exact numeric literals (e.g. 64-bit
 * integers beyond Number.MAX_SAFE_INTEGER, trailing decimal zeros, scientific notation)
 * and exact raw string tokens. Caller validates syntax with JSON.parse first.
 */
function parseLosslessJsonAst(raw: string): JsonAstNode {
  let i = 0;
  const len = raw.length;

  const skipWhitespace = () => {
    while (i < len) {
      const ch = raw.charCodeAt(i);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        i += 1;
      } else {
        break;
      }
    }
  };

  const readStringToken = (): { raw: string; value: string } => {
    const start = i;
    i += 1; // opening quote
    while (i < len) {
      const ch = raw.charCodeAt(i);
      if (ch === 0x5c) {
        // backslash escape
        i += 2;
      } else if (ch === 0x22) {
        i += 1; // closing quote
        const token = raw.slice(start, i);
        return { raw: token, value: JSON.parse(token) as string };
      } else {
        i += 1;
      }
    }
    throw new SyntaxError('Unterminated JSON string');
  };

  const readNumberToken = (): string => {
    const start = i;
    while (i < len) {
      const ch = raw[i];
      if (
        (ch >= '0' && ch <= '9') ||
        ch === '-' ||
        ch === '+' ||
        ch === '.' ||
        ch === 'e' ||
        ch === 'E'
      ) {
        i += 1;
      } else {
        break;
      }
    }
    return raw.slice(start, i);
  };

  const parseValue = (): JsonAstNode => {
    skipWhitespace();
    const ch = raw[i];
    if (ch === '{') {
      i += 1;
      const entries: { key: string; rawKey: string; value: JsonAstNode }[] = [];
      skipWhitespace();
      if (raw[i] === '}') {
        i += 1;
        return { kind: 'object', entries };
      }
      while (i < len) {
        skipWhitespace();
        const keyTok = readStringToken();
        skipWhitespace();
        if (raw[i] !== ':') throw new SyntaxError('Expected : in JSON object');
        i += 1;
        const val = parseValue();
        entries.push({ key: keyTok.value, rawKey: keyTok.raw, value: val });
        skipWhitespace();
        if (raw[i] === ',') {
          i += 1;
        } else if (raw[i] === '}') {
          i += 1;
          break;
        } else {
          throw new SyntaxError('Expected , or } in JSON object');
        }
      }
      return { kind: 'object', entries };
    }

    if (ch === '[') {
      i += 1;
      const items: JsonAstNode[] = [];
      skipWhitespace();
      if (raw[i] === ']') {
        i += 1;
        return { kind: 'array', items };
      }
      while (i < len) {
        items.push(parseValue());
        skipWhitespace();
        if (raw[i] === ',') {
          i += 1;
        } else if (raw[i] === ']') {
          i += 1;
          break;
        } else {
          throw new SyntaxError('Expected , or ] in JSON array');
        }
      }
      return { kind: 'array', items };
    }

    if (ch === '"') {
      const tok = readStringToken();
      return { kind: 'string', value: tok.value, raw: tok.raw };
    }

    if (raw.startsWith('true', i)) {
      i += 4;
      return { kind: 'boolean', value: true };
    }

    if (raw.startsWith('false', i)) {
      i += 5;
      return { kind: 'boolean', value: false };
    }

    if (raw.startsWith('null', i)) {
      i += 4;
      return { kind: 'null' };
    }

    const numRaw = readNumberToken();
    if (!numRaw) throw new SyntaxError('Unexpected token in JSON');
    return { kind: 'number', raw: numRaw };
  };

  return parseValue();
}

export function formatJsonAst(node: JsonAstNode, indent = 2, depth = 0): string {
  const pad = ' '.repeat(indent * depth);
  const childPad = ' '.repeat(indent * (depth + 1));

  switch (node.kind) {
    case 'null':
      return 'null';
    case 'boolean':
      return node.value ? 'true' : 'false';
    case 'number':
      return node.raw;
    case 'string':
      return node.raw;
    case 'array': {
      if (node.items.length === 0) return '[]';
      const formattedItems = node.items.map((item) => `${childPad}${formatJsonAst(item, indent, depth + 1)}`);
      return `[\n${formattedItems.join(',\n')}\n${pad}]`;
    }
    case 'object': {
      if (node.entries.length === 0) return '{}';
      const formattedEntries = node.entries.map(
        (entry) => `${childPad}${entry.rawKey}: ${formatJsonAst(entry.value, indent, depth + 1)}`
      );
      return `{\n${formattedEntries.join(',\n')}\n${pad}}`;
    }
  }
}

export function minifyJsonAst(node: JsonAstNode): string {
  switch (node.kind) {
    case 'null':
      return 'null';
    case 'boolean':
      return node.value ? 'true' : 'false';
    case 'number':
      return node.raw;
    case 'string':
      return node.raw;
    case 'array':
      return `[${node.items.map(minifyJsonAst).join(',')}]`;
    case 'object':
      return `{${node.entries.map((entry) => `${entry.rawKey}:${minifyJsonAst(entry.value)}`).join(',')}}`;
  }
}

export function parseJsonText(raw: string, indent = 2): JsonParseResult {
  try {
    const parsed = JSON.parse(raw);
    const ast = parseLosslessJsonAst(raw);
    return {
      ok: true,
      value: parsed,
      ast,
      pretty: formatJsonAst(ast, indent),
      minified: minifyJsonAst(ast),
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
      ast: result.ast,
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
  return { ok: true, value: result.minified, parsed: result.value, ast: result.ast };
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
