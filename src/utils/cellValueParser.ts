import { compactJsonForSave, isJsonColumnType } from './jsonCell';

export type ParsedCellResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

const INT_TYPE_RE = /^(tinyint|smallint|mediumint|int|int2|int4|int8|integer|bigint|serial|smallserial|bigserial|unsigned)/i;
const FLOAT_TYPE_RE = /^(float|float4|float8|double|real|numeric|decimal|money|smallmoney|number)/i;
const BOOL_TYPE_RE = /^(bool|boolean|bit)$/i;
const DATE_ONLY_TYPE_RE = /^date$/i;
const DATETIME_TYPE_RE = /^(datetime|datetime2|smalldatetime|datetimeoffset|timestamp|timestamptz|timestamp\s+with|timestamp\s+without)/i;
const TIME_ONLY_TYPE_RE = /^(time|timetz|time\s+with|time\s+without)$/i;

export type TemporalColumnKind = 'date' | 'datetime' | 'time';

export function getTemporalColumnKind(dataTypeName: string): TemporalColumnKind | null {
  const base = dataTypeName.trim().toLowerCase().split('(')[0].trim();
  if (DATE_ONLY_TYPE_RE.test(base)) return 'date';
  if (DATETIME_TYPE_RE.test(base)) return 'datetime';
  if (TIME_ONLY_TYPE_RE.test(base)) return 'time';
  return null;
}

export interface ParsedTemporalParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hours: number; // 0-23
  minutes: number; // 0-59
  seconds: number; // 0-59
  fraction: string; // e.g. "" or ".123"
  timezone: string; // e.g. "" or "Z" or "+02:00"
  separator: 'T' | ' ';
}

const pad2 = (n: number) => String(Math.max(0, Math.floor(n))).padStart(2, '0');
const pad4 = (n: number) => String(Math.max(0, Math.floor(n))).padStart(4, '0');

export function parseTemporalValue(raw: string): ParsedTemporalParts | null {
  const s = raw.trim();
  if (!s) return null;

  // Match ISO / SQL date or datetime: YYYY-MM-DD[T| HH:mm[:ss[.fff]][Z|±HH:MM]]
  const dtMatch = s.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:([T ])(\d{1,2}):(\d{1,2})(?::(\d{1,2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i
  );
  if (dtMatch) {
    const year = Number(dtMatch[1]);
    const month = Number(dtMatch[2]);
    const day = Number(dtMatch[3]);
    const separator = dtMatch[4] === ' ' ? ' ' : 'T';
    const hours = dtMatch[5] !== undefined ? Number(dtMatch[5]) : 0;
    const minutes = dtMatch[6] !== undefined ? Number(dtMatch[6]) : 0;
    const seconds = dtMatch[7] !== undefined ? Number(dtMatch[7]) : 0;
    const rawFrac = dtMatch[8] ?? '';
    const fraction = /^\.0+$/.test(rawFrac) ? '' : rawFrac;
    const timezone = dtMatch[9] ?? '';
    if (month < 1 || month > 12 || day < 1 || day > 31 || hours > 23 || minutes > 59 || seconds > 59) {
      return null;
    }
    return { year, month, day, hours, minutes, seconds, fraction, timezone, separator };
  }

  // Match time-only: HH:mm[:ss[.fff]]
  const timeMatch = s.match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(\.\d+)?)?$/);
  if (timeMatch) {
    const now = new Date();
    const hours = Number(timeMatch[1]);
    const minutes = Number(timeMatch[2]);
    const seconds = timeMatch[3] !== undefined ? Number(timeMatch[3]) : 0;
    const rawFrac = timeMatch[4] ?? '';
    const fraction = /^\.0+$/.test(rawFrac) ? '' : rawFrac;
    if (hours > 23 || minutes > 59 || seconds > 59) return null;
    return {
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      day: now.getDate(),
      hours,
      minutes,
      seconds,
      fraction,
      timezone: '',
      separator: ' ',
    };
  }

  // Fallback to JS Date parsing for formats like "06/04/2022 03:00:00"
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return {
      year: parsed.getFullYear(),
      month: parsed.getMonth() + 1,
      day: parsed.getDate(),
      hours: parsed.getHours(),
      minutes: parsed.getMinutes(),
      seconds: parsed.getSeconds(),
      fraction: '',
      timezone: '',
      separator: ' ',
    };
  }

  return null;
}

export function formatTemporalValue(parts: ParsedTemporalParts, kind: TemporalColumnKind): string {
  const datePart = `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)}`;
  if (kind === 'date') {
    return datePart;
  }
  const timePart = `${pad2(parts.hours)}:${pad2(parts.minutes)}:${pad2(parts.seconds)}${parts.fraction}`;
  if (kind === 'time') {
    return timePart;
  }
  // Use space separator for SQL-standard datetime when no timezone suffix is present,
  // or preserve 'T' when timezone offset/Z is present (e.g., timestamptz / datetimeoffset).
  const sep = parts.timezone ? 'T' : ' ';
  return `${datePart}${sep}${timePart}${parts.timezone}`;
}

export function isStringLikeType(dataTypeName: string): boolean {
  const base = dataTypeName.trim().toLowerCase().split('(')[0].trim();
  return !(INT_TYPE_RE.test(base) || FLOAT_TYPE_RE.test(base) || BOOL_TYPE_RE.test(base) || isJsonColumnType(base));
}

export function parseTypedCellValue(rawInput: string, dataTypeName: string): ParsedCellResult {
  const base = dataTypeName.trim().toLowerCase().split('(')[0].trim();

  if (isJsonColumnType(base)) {
    const compacted = compactJsonForSave(rawInput);
    if (!compacted.ok) {
      return { ok: false, error: `Invalid JSON for ${dataTypeName}: ${compacted.error}` };
    }
    return { ok: true, value: compacted.value };
  }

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
