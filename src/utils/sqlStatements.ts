import type { DatabaseKind } from '../api/types';

export interface SqlStatement {
  index: number;
  batchIndex: number;
  sql: string;
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
  firstLinePreview: string;
}

function buildLineStarts(sql: string): number[] {
  const starts = [0];
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function isIdentChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function supportsHashComments(kind?: DatabaseKind | null): boolean {
  return kind === 'MySql';
}

function supportsNestedBlockComments(kind?: DatabaseKind | null): boolean {
  return kind === 'Postgres' || kind === 'SqlServer' || kind === 'Firebird';
}

function supportsBackslashEscapes(kind?: DatabaseKind | null): boolean {
  return kind === 'MySql';
}

function supportsBackticks(kind?: DatabaseKind | null): boolean {
  return kind === 'MySql' || kind === 'Sqlite';
}

function supportsBrackets(kind?: DatabaseKind | null): boolean {
  return kind === 'SqlServer' || kind === 'Sqlite';
}

function scanSingleQuoted(sql: string, start: number, allowBackslash: boolean): number {
  const n = sql.length;
  let i = start + 1;
  while (i < n) {
    if (allowBackslash && sql[i] === '\\' && i + 1 < n) {
      i += 2;
      continue;
    }
    if (sql[i] === "'") {
      if (i + 1 < n && sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return n;
}

function scanDoubleQuoted(sql: string, start: number, allowBackslash: boolean): number {
  const n = sql.length;
  let i = start + 1;
  while (i < n) {
    if (allowBackslash && sql[i] === '\\' && i + 1 < n) {
      i += 2;
      continue;
    }
    if (sql[i] === '"') {
      if (i + 1 < n && sql[i + 1] === '"') {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return n;
}

function scanDelimited(sql: string, start: number, closeChar: string): number {
  const n = sql.length;
  let i = start + 1;
  while (i < n) {
    if (sql[i] === closeChar) {
      if (i + 1 < n && sql[i + 1] === closeChar) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return n;
}

function matchDollarTag(sql: string, i: number): string | null {
  const n = sql.length;
  if (i + 1 < n && sql[i + 1] === '$') return '$$';
  if (i + 1 < n && /[A-Za-z_]/.test(sql[i + 1])) {
    let j = i + 2;
    while (j < n && /[A-Za-z0-9_]/.test(sql[j])) j++;
    if (j < n && sql[j] === '$') {
      return sql.slice(i, j + 1);
    }
  }
  return null;
}

function makePreview(rawSql: string): string {
  const collapsed = rawSql.replace(/\s+/g, ' ').trim();
  return collapsed.length > 72 ? `${collapsed.slice(0, 69)}...` : collapsed;
}

function isStandaloneGoLine(line: string): boolean {
  const trimmed = line.trim();
  if (!/^go\b/i.test(trimmed)) return false;
  const rest = trimmed.slice(2).trim();
  return rest === '' || rest === ';' || rest.startsWith('--');
}

function matchMySqlDelimiterDirective(line: string): string | null {
  const m = /^\s*delimiter\s+(\S+)\s*$/i.exec(line);
  return m ? m[1] : null;
}

function matchFirebirdSetTerm(line: string, currentDelimiter: string): string | null {
  const trimmed = line.trim();
  const escaped = currentDelimiter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^set\\s+term\\s+(\\S+)\\s*${escaped}\\s*$`, 'i').exec(trimmed);
  return m ? m[1] : null;
}

/**
 * Parses a SQL script into complete top-level statements using dialect-aware lexical rules.
 *
 * - MySQL: `#` line comments, backslash string escapes, backticks, `DELIMITER` directives,
 *   and `CREATE PROCEDURE/FUNCTION/TRIGGER/EVENT ... BEGIN ... END` blocks.
 * - PostgreSQL: `$$...$$` / `$tag$...$tag$` dollar-quoting, `E'...'` strings, nested block comments.
 * - SQL Server: `[...]` identifiers, nested block comments, standalone `GO` batch separators,
 *   and T-SQL `BEGIN ... END` compound blocks (excluding `BEGIN TRAN[SACTION]`).
 * - SQLite: `CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END;` blocks.
 * - Firebird: `q'...'` alternative string quotes, nested block comments, `SET TERM` directives.
 */
export function parseSqlStatements(sql: string, kind?: DatabaseKind | null): SqlStatement[] {
  if (!sql) return [];

  const lineStarts = buildLineStarts(sql);
  const statements: SqlStatement[] = [];
  const n = sql.length;

  let delimiter = ';';
  let i = 0;
  let batchIndex = 0;
  let stmtStart = -1;
  let lastCodeEnd = -1;
  let compoundDepth = 0;
  let pendingRoutineTrigger = false;
  let prevKeyword = '';
  let prevPrevKeyword = '';

  const finalizeStatement = (endOffsetIncludingDelim: number) => {
    if (stmtStart < 0 || lastCodeEnd < stmtStart) {
      stmtStart = -1;
      lastCodeEnd = -1;
      compoundDepth = 0;
      pendingRoutineTrigger = false;
      prevKeyword = '';
      prevPrevKeyword = '';
      return;
    }

    const effectiveEnd = Math.max(lastCodeEnd, endOffsetIncludingDelim);
    const rawSlice = sql.slice(stmtStart, effectiveEnd).trim();
    if (rawSlice.length > 0) {
      const startLine = offsetToLine(lineStarts, stmtStart);
      const endLine = offsetToLine(lineStarts, Math.max(stmtStart, effectiveEnd - 1));
      statements.push({
        index: statements.length,
        batchIndex,
        sql: rawSlice,
        startOffset: stmtStart,
        endOffset: effectiveEnd,
        startLine,
        endLine,
        firstLinePreview: makePreview(rawSlice),
      });
    }

    stmtStart = -1;
    lastCodeEnd = -1;
    compoundDepth = 0;
    pendingRoutineTrigger = false;
    prevKeyword = '';
    prevPrevKeyword = '';
  };

  while (i < n) {
    const atLineStart = i === 0 || sql[i - 1] === '\n';

    // Handle line-oriented directives only when at line start and outside strings/comments
    if (atLineStart && compoundDepth === 0) {
      let lineEnd = sql.indexOf('\n', i);
      if (lineEnd < 0) lineEnd = n;
      const lineText = sql.slice(i, lineEnd).replace(/\r$/, '');

      if (kind === 'SqlServer' && isStandaloneGoLine(lineText)) {
        finalizeStatement(lastCodeEnd);
        batchIndex++;
        i = lineEnd < n ? lineEnd + 1 : n;
        continue;
      }

      if (kind === 'MySql') {
        const nextDelim = matchMySqlDelimiterDirective(lineText);
        if (nextDelim) {
          finalizeStatement(lastCodeEnd);
          delimiter = nextDelim;
          i = lineEnd < n ? lineEnd + 1 : n;
          continue;
        }
      }

      if (kind === 'Firebird') {
        const nextTerm = matchFirebirdSetTerm(lineText, delimiter);
        if (nextTerm) {
          finalizeStatement(lastCodeEnd);
          delimiter = nextTerm;
          i = lineEnd < n ? lineEnd + 1 : n;
          continue;
        }
      }
    }

    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : '';

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i++;
      continue;
    }

    // `--` line comment
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    // MySQL `#` line comment
    if (supportsHashComments(kind) && ch === '#') {
      i++;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    // `/* ... */` block comment (keep MySQL executable `/*!...*/` as code)
    if (ch === '/' && next === '*') {
      const isMySqlExecutableComment = kind === 'MySql' && i + 2 < n && sql[i + 2] === '!';
      const allowNesting = supportsNestedBlockComments(kind);
      const startComment = i;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (allowNesting && sql[i] === '/' && i + 1 < n && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && i + 1 < n && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (isMySqlExecutableComment) {
        if (stmtStart < 0) stmtStart = startComment;
        lastCodeEnd = i;
      }
      continue;
    }

    // Custom/default statement delimiter when not inside a compound block (or Firebird PSQL header declarations)
    if (compoundDepth === 0 && !(kind === 'Firebird' && pendingRoutineTrigger) && sql.startsWith(delimiter, i)) {
      const delimEnd = i + delimiter.length;
      if (stmtStart >= 0) {
        finalizeStatement(delimiter === ';' ? delimEnd : lastCodeEnd);
      }
      i = delimEnd;
      continue;
    }

    // From here on we are looking at real SQL code
    if (stmtStart < 0) {
      stmtStart = i;
    }

    // PostgreSQL dollar-quoted string
    if (kind === 'Postgres' && ch === '$') {
      const tag = matchDollarTag(sql, i);
      if (tag) {
        const closeIdx = sql.indexOf(tag, i + tag.length);
        i = closeIdx >= 0 ? closeIdx + tag.length : n;
        lastCodeEnd = i;
        continue;
      }
    }

    // PostgreSQL E'...' C-style escaped string
    if (kind === 'Postgres' && (ch === 'e' || ch === 'E') && next === "'" && (i === 0 || !isIdentChar(sql[i - 1]))) {
      i = scanSingleQuoted(sql, i + 1, true);
      lastCodeEnd = i;
      continue;
    }

    // Firebird q'<delim>...<closing_delim>'
    if (kind === 'Firebird' && (ch === 'q' || ch === 'Q') && next === "'" && (i === 0 || !isIdentChar(sql[i - 1])) && i + 2 < n) {
      const openDelim = sql[i + 2];
      const closeDelim =
        openDelim === '{' ? '}' :
        openDelim === '[' ? ']' :
        openDelim === '(' ? ')' :
        openDelim === '<' ? '>' :
        openDelim;
      const closeIdx = sql.indexOf(`${closeDelim}'`, i + 3);
      i = closeIdx >= 0 ? closeIdx + 2 : n;
      lastCodeEnd = i;
      continue;
    }

    // Single-quoted string
    if (ch === "'") {
      i = scanSingleQuoted(sql, i, supportsBackslashEscapes(kind));
      lastCodeEnd = i;
      continue;
    }

    // Double-quoted identifier / string
    if (ch === '"') {
      i = scanDoubleQuoted(sql, i, supportsBackslashEscapes(kind));
      lastCodeEnd = i;
      continue;
    }

    // Backtick identifier (MySQL / SQLite)
    if (supportsBackticks(kind) && ch === '`') {
      i = scanDelimited(sql, i, '`');
      lastCodeEnd = i;
      continue;
    }

    // Bracket identifier (SQL Server / SQLite)
    if (supportsBrackets(kind) && ch === '[') {
      i = scanDelimited(sql, i, ']');
      lastCodeEnd = i;
      continue;
    }

    // Keyword tracking for compound BEGIN...END blocks (triggers, procedures, Firebird blocks, T-SQL BEGIN/END)
    if (/[A-Za-z_]/.test(ch)) {
      const wordStart = i;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i])) {
        // Stop before a custom delimiter (e.g. `END$$` when `DELIMITER $$` is active)
        if (delimiter !== ';' && sql.startsWith(delimiter, i)) {
          break;
        }
        i++;
      }
      const upper = sql.slice(wordStart, i).toUpperCase();
      lastCodeEnd = i;

      // Look ahead for the next word when seeing BEGIN/END
      if (upper === 'TRIGGER' && (kind === 'Sqlite' || kind === 'MySql')) {
        if (prevKeyword === 'CREATE' || prevKeyword === 'TEMP' || prevKeyword === 'TEMPORARY' || prevKeyword === 'EXISTS') {
          pendingRoutineTrigger = true;
        }
      } else if (
        kind === 'MySql' &&
        (upper === 'PROCEDURE' || upper === 'FUNCTION' || upper === 'EVENT') &&
        (prevKeyword === 'CREATE' || prevPrevKeyword === 'CREATE' || prevKeyword === 'EXISTS')
      ) {
        pendingRoutineTrigger = true;
      } else if (
        kind === 'Firebird' &&
        ((upper === 'BLOCK' && prevKeyword === 'EXECUTE') ||
          ((upper === 'PROCEDURE' || upper === 'TRIGGER' || upper === 'FUNCTION') &&
            (prevKeyword === 'CREATE' ||
              prevKeyword === 'RECREATE' ||
              prevKeyword === 'ALTER' ||
              prevKeyword === 'OR' ||
              prevPrevKeyword === 'CREATE' ||
              prevPrevKeyword === 'RECREATE' ||
              prevPrevKeyword === 'ALTER')))
      ) {
        pendingRoutineTrigger = true;
      } else if (upper === 'BEGIN') {
        const lookahead = sql.slice(i).match(/^\s*([A-Za-z_]+)/);
        const nextWord = lookahead ? lookahead[1].toUpperCase() : '';
        if (kind === 'SqlServer') {
          // T-SQL `BEGIN TRAN`, `BEGIN TRANSACTION`, `BEGIN DISTRIBUTED` start a tx, NOT a compound block
          if (nextWord !== 'TRAN' && nextWord !== 'TRANSACTION' && nextWord !== 'DISTRIBUTED') {
            compoundDepth++;
          }
        } else if (kind === 'Firebird') {
          compoundDepth++;
          pendingRoutineTrigger = false;
        } else if (pendingRoutineTrigger || compoundDepth > 0) {
          compoundDepth++;
          pendingRoutineTrigger = false;
        }
      } else if (upper === 'CASE' && compoundDepth > 0) {
        // Inside compound blocks, CASE ... END also closes with END
        compoundDepth++;
      } else if (upper === 'END' && compoundDepth > 0) {
        // Ignore `END IF` / `END LOOP` / `END WHILE` / `END REPEAT` in MySQL stored routines
        const lookahead = sql.slice(i).match(/^\s*([A-Za-z_]+)/);
        const nextWord = lookahead ? lookahead[1].toUpperCase() : '';
        const isFlowControlEnd =
          kind === 'MySql' &&
          (nextWord === 'IF' || nextWord === 'LOOP' || nextWord === 'WHILE' || nextWord === 'REPEAT');
        if (!isFlowControlEnd) {
          compoundDepth--;
        }
      }

      prevPrevKeyword = prevKeyword;
      prevKeyword = upper;
      continue;
    }

    lastCodeEnd = i + 1;
    i++;
  }

  finalizeStatement(lastCodeEnd);
  return statements;
}

export function findStatementAtLine(statements: SqlStatement[], lineNumber: number): SqlStatement | null {
  for (const stmt of statements) {
    if (lineNumber >= stmt.startLine && lineNumber <= stmt.endLine) {
      return stmt;
    }
  }
  return null;
}

export function findStatementAtOffset(statements: SqlStatement[], offset: number): SqlStatement | null {
  for (const stmt of statements) {
    if (offset >= stmt.startOffset && offset <= stmt.endOffset) {
      return stmt;
    }
  }
  return null;
}

export function positionToOffset(sql: string, lineNumber: number, column: number): number {
  const targetLine = Math.max(1, lineNumber);
  let line = 1;
  let idx = 0;
  while (line < targetLine && idx < sql.length) {
    if (sql[idx] === '\n') line++;
    idx++;
  }
  const colOffset = Math.max(0, column - 1);
  let lineEnd = sql.indexOf('\n', idx);
  if (lineEnd < 0) lineEnd = sql.length;
  return Math.min(idx + colOffset, lineEnd);
}

/**
 * Joins one or more parsed statements into an executable SQL string for the target dialect,
 * preserving SQL Server `GO` batch boundaries rather than splitting statements that belong to the same batch.
 */
export function buildExecutableSqlFromStatements(
  statements: SqlStatement[],
  kind?: DatabaseKind | null
): string {
  if (statements.length === 0) return '';
  if (statements.length === 1) return statements[0].sql;

  const parts: string[] = [];
  for (let idx = 0; idx < statements.length; idx++) {
    const stmt = statements[idx];
    const trimmed = stmt.sql.trim();
    const next = idx + 1 < statements.length ? statements[idx + 1] : null;
    const crossingGoBatch = kind === 'SqlServer' && next !== null && stmt.batchIndex !== next.batchIndex;

    if (next === null) {
      parts.push(trimmed);
    } else if (crossingGoBatch) {
      parts.push(trimmed, '\nGO\n');
    } else {
      const needsSemi = !trimmed.endsWith(';');
      parts.push(needsSemi ? `${trimmed};` : trimmed, '\n\n');
    }
  }

  return parts.join('');
}
