export type ParsedCellResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

const INT_TYPE_RE = /^(tinyint|smallint|mediumint|int|int2|int4|int8|integer|bigint|serial|smallserial|bigserial|unsigned)/i;
const FLOAT_TYPE_RE = /^(float|float4|float8|double|real|numeric|decimal|money|smallmoney|number)/i;
const BOOL_TYPE_RE = /^(bool|boolean|bit)$/i;

export function isStringLikeType(dataTypeName: string): boolean {
  const base = dataTypeName.trim().toLowerCase().split('(')[0].trim();
  return !(INT_TYPE_RE.test(base) || FLOAT_TYPE_RE.test(base) || BOOL_TYPE_RE.test(base));
}

export function parseTypedCellValue(rawInput: string, dataTypeName: string): ParsedCellResult {
  const base = dataTypeName.trim().toLowerCase().split('(')[0].trim();

  if (BOOL_TYPE_RE.test(base)) {
    const norm = rawInput.trim().toLowerCase();
    if (norm === 'true' || norm === 't' || norm === '1' || norm === 'yes') {
      return { ok: true, value: true };
    }
    if (norm === 'false' || norm === 'f' || norm === '0' || norm === 'no') {
      return { ok: true, value: false };
    }
    return { ok: false, error: `Expected boolean (true/false/1/0) for ${dataTypeName}` };
  }

  if (INT_TYPE_RE.test(base)) {
    const trimmed = rawInput.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) {
      return { ok: false, error: `Expected integer for ${dataTypeName}` };
    }
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num)) {
      return { ok: false, error: `Integer out of safe JS range for ${dataTypeName}` };
    }
    return { ok: true, value: num };
  }

  if (FLOAT_TYPE_RE.test(base)) {
    const trimmed = rawInput.trim();
    if (trimmed === '') {
      return { ok: false, error: `Expected number for ${dataTypeName} (or set NULL)` };
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      return { ok: false, error: `Expected valid number for ${dataTypeName}` };
    }
    return { ok: true, value: num };
  }

  // String, date, JSON, UUID, etc. — preserve exact text including empty string ""
  return { ok: true, value: rawInput };
}
