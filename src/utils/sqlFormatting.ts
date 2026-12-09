import { format as formatSqlLib, type SqlLanguage } from 'sql-formatter';
import type { DatabaseKind } from '../api/types';

export function mapKindToFormatterLanguage(kind?: DatabaseKind | null): SqlLanguage {
  switch (kind) {
    case 'MySql':
      return 'mysql';
    case 'Postgres':
      return 'postgresql';
    case 'SqlServer':
      return 'tsql';
    case 'Sqlite':
      return 'sqlite';
    default:
      return 'sql';
  }
}

export interface FormatSqlResult {
  formatted: string;
  changed: boolean;
  unsupportedReason?: string;
}

/**
 * Lexically detects valid dialect constructs that `sql-formatter` would rewrite into invalid SQL:
 * 1. Adjacent single-quoted string literals separated by a newline (e.g. PostgreSQL `SELECT 'foo'\n'bar';`),
 *    which `sql-formatter` collapses onto a single line (`SELECT 'foo' 'bar';` -> syntax error in Postgres).
 * 2. Firebird alternative string quoting (`q'{hello}'`, `Q'[hello]'`, etc.), which the generic SQL dialect
 *    splits into `q '{hello}'`.
 */
export function detectUnsupportedFormatConstruct(sql: string, kind?: DatabaseKind | null): string | null {
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : '';

    // Line comment
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    // MySQL `#` line comment
    if (kind === 'MySql' && ch === '#') {
      i++;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment (nested-aware)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && i + 1 < n && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && i + 1 < n && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    // Double-quoted, backtick-quoted, or bracketed identifiers
    if (ch === '"' || ch === '`' || ch === '[') {
      const closeCh = ch === '[' ? ']' : ch;
      i++;
      while (i < n) {
        if (sql[i] === closeCh) {
          if (i + 1 < n && sql[i + 1] === closeCh) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // PostgreSQL dollar-quoted string literal ($tag$...$tag$)
    if (ch === '$') {
      const tagMatch = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx >= 0) {
          i = endIdx + tag.length;
          continue;
        }
        break;
      }
    }

    // Firebird alternative string quoting: q'<delim>...<closing_delim>'
    if ((ch === 'q' || ch === 'Q') && next === "'") {
      const prev = i > 0 ? sql[i - 1] : '';
      const precededByIdent = /[A-Za-z0-9_$]/.test(prev);
      if (!precededByIdent && (kind === 'Firebird' || !kind)) {
        return "Formatting skipped: Firebird q'...' alternative string quoting is not supported by the SQL formatter.";
      }
    }

    // Single-quoted string literal
    if (ch === "'") {
      // Check if PostgreSQL C-style escape string (E'...')
      const prev = i > 0 ? sql[i - 1] : '';
      const prevPrev = i > 1 ? sql[i - 2] : '';
      const isBackslashEscaped =
        (prev === 'e' || prev === 'E') && !/[A-Za-z0-9_$]/.test(prevPrev);

      i++;
      while (i < n) {
        if (isBackslashEscaped && sql[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (i + 1 < n && sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }

      // Look ahead across whitespace and comments for an adjacent newline-separated string literal
      let j = i;
      let sawNewline = false;
      while (j < n) {
        const c = sql[j];
        const cNext = j + 1 < n ? sql[j + 1] : '';
        if (c === '\n' || c === '\r') {
          sawNewline = true;
          j++;
        } else if (c === ' ' || c === '\t' || c === '\f') {
          j++;
        } else if (c === '-' && cNext === '-') {
          j += 2;
          while (j < n && sql[j] !== '\n') j++;
        } else if (kind === 'MySql' && c === '#') {
          j++;
          while (j < n && sql[j] !== '\n') j++;
        } else if (c === '/' && cNext === '*') {
          let depth = 1;
          j += 2;
          while (j < n && depth > 0) {
            if (sql[j] === '\n' || sql[j] === '\r') sawNewline = true;
            if (sql[j] === '/' && j + 1 < n && sql[j + 1] === '*') {
              depth++;
              j += 2;
            } else if (sql[j] === '*' && j + 1 < n && sql[j + 1] === '/') {
              depth--;
              j += 2;
            } else {
              j++;
            }
          }
        } else {
          break;
        }
      }

      if (sawNewline && j < n && sql[j] === "'") {
        return 'Formatting skipped: adjacent newline-separated string literals are not safely preserved by the SQL formatter.';
      }
      continue;
    }

    i++;
  }

  return null;
}

export function formatSqlQueryWithResult(sql: string, kind?: DatabaseKind | null): FormatSqlResult {
  if (!sql.trim()) {
    return { formatted: sql, changed: false };
  }

  const unsupported = detectUnsupportedFormatConstruct(sql, kind);
  if (unsupported) {
    return { formatted: sql, changed: false, unsupportedReason: unsupported };
  }

  const language = mapKindToFormatterLanguage(kind);
  try {
    const formatted = formatSqlLib(sql, {
      language,
      keywordCase: 'upper',
      tabWidth: 2,
      linesBetweenQueries: 2,
    });
    return { formatted, changed: formatted !== sql };
  } catch {
    return {
      formatted: sql,
      changed: false,
      unsupportedReason: `Formatting unsupported: could not safely format this${kind ? ` ${kind}` : ''} SQL statement.`,
    };
  }
}

export function formatSqlQuery(sql: string, kind?: DatabaseKind | null): string {
  return formatSqlQueryWithResult(sql, kind).formatted;
}

export function quoteIdentifier(kind: DatabaseKind, ident: string): string {
  switch (kind) {
    case 'SqlServer':
      return `[${ident.replace(/\]/g, ']]')}]`;
    case 'MySql':
      return `\`${ident.replace(/`/g, '``')}\``;
    default:
      return `"${ident.replace(/"/g, '""')}"`;
  }
}

export function formatQualifiedObject(kind: DatabaseKind, schema: string | null | undefined, table: string): string {
  const quotedTable = quoteIdentifier(kind, table);
  if (!schema || kind === 'Sqlite' || kind === 'Firebird') {
    return quotedTable;
  }
  return `${quoteIdentifier(kind, schema)}.${quotedTable}`;
}

export function buildPreviewTableSql(kind: DatabaseKind, schema: string | null | undefined, table: string): string {
  const target = formatQualifiedObject(kind, schema, table);
  return `SELECT * FROM ${target};`;
}
