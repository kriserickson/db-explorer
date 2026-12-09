import type { Monaco } from '@monaco-editor/react';
import type * as monacoNs from 'monaco-editor';
import type { DatabaseKind, DatabaseSchemaResponse, SchemaTableInfo } from '../api/types';
import { schemaCacheKey, useWorkspaceStore } from '../store/useWorkspaceStore';
import { SQL_DIALECT_LANGUAGE_IDS } from './sqlDialectLanguages';
import { formatQualifiedObject } from './sqlFormatting';

const COMMON_KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'AS',
  'JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL OUTER JOIN', 'ON',
  'GROUP BY', 'ORDER BY', 'HAVING', 'DISTINCT', 'UNION', 'UNION ALL',
  'INSERT INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE FROM',
  'CREATE TABLE', 'ALTER TABLE', 'DROP TABLE', 'CREATE INDEX',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX',
  'COALESCE', 'CAST', 'EXISTS', 'BETWEEN', 'LIKE', 'ASC', 'DESC',
];

const DIALECT_KEYWORDS: Record<DatabaseKind, string[]> = {
  SqlServer: ['TOP', 'GO', 'GETDATE()', 'SYSDATETIME()', 'NOLOCK', 'OFFSET', 'FETCH NEXT', 'ISNULL', 'IDENTITY'],
  Postgres: ['LIMIT', 'OFFSET', 'RETURNING', 'ILIKE', 'NOW()', 'ON CONFLICT', 'JSONB', 'SERIAL'],
  MySql: ['LIMIT', 'OFFSET', 'IFNULL', 'NOW()', 'AUTO_INCREMENT', 'ON DUPLICATE KEY UPDATE', 'SHOW TABLES'],
  Sqlite: ['LIMIT', 'OFFSET', 'RETURNING', 'ROWID', 'IFNULL', 'DATETIME(\'now\')', 'ON CONFLICT', 'PRAGMA'],
  Firebird: ['FIRST', 'SKIP', 'ROWS', 'TO', 'RETURNING', 'CURRENT_TIMESTAMP', 'GEN_ID'],
};

let registered = false;

function unquoteIdent(token: string): string {
  return token.replace(/^["`[]|["`\]]$/g, '').replace(/""|``|\]\]/g, (m) => m[0]);
}

function defaultSchemaForKind(kind: DatabaseKind): string | null {
  switch (kind) {
    case 'Postgres':
      return 'public';
    case 'SqlServer':
      return 'dbo';
    case 'Sqlite':
      return 'main';
    case 'Firebird':
      return 'default';
    default:
      return null;
  }
}

export function extractAliases(
  sql: string,
  tables: SchemaTableInfo[],
  kind: DatabaseKind
): Map<string, SchemaTableInfo> {
  const byQualified = new Map<string, SchemaTableInfo>();
  const byUnqualified = new Map<string, SchemaTableInfo[]>();

  for (const t of tables) {
    byQualified.set(`${t.schema.toLowerCase()}.${t.name.toLowerCase()}`, t);
    const list = byUnqualified.get(t.name.toLowerCase()) ?? [];
    list.push(t);
    byUnqualified.set(t.name.toLowerCase(), list);
  }

  const defaultSchema = defaultSchemaForKind(kind);
  const aliasMap = new Map<string, SchemaTableInfo>();
  const regex =
    /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:([\w"`[\]]+)\.)?([\w"`[\]]+)(?:\s+(?:AS\s+)?([a-zA-Z_][\w$]*))?/gi;
  const reserved = new Set([
    'where', 'on', 'set', 'inner', 'left', 'right', 'full', 'cross', 'join',
    'group', 'order', 'having', 'limit', 'union', 'values', 'select',
  ]);

  let m: RegExpExecArray | null;
  while ((m = regex.exec(sql)) !== null) {
    const rawSchema = m[1] ? unquoteIdent(m[1]).toLowerCase() : null;
    const rawTable = unquoteIdent(m[2]).toLowerCase();

    let tbl: SchemaTableInfo | undefined;
    if (rawSchema) {
      tbl = byQualified.get(`${rawSchema}.${rawTable}`);
    } else {
      const candidates = byUnqualified.get(rawTable);
      if (candidates && candidates.length === 1) {
        tbl = candidates[0];
      } else if (candidates && candidates.length > 1) {
        tbl =
          (defaultSchema
            ? candidates.find((c) => c.schema.toLowerCase() === defaultSchema)
            : undefined) ?? candidates[0];
      }
    }

    if (!tbl) continue;

    aliasMap.set(`${tbl.schema.toLowerCase()}.${tbl.name.toLowerCase()}`, tbl);
    if (!aliasMap.has(tbl.name.toLowerCase()) || rawSchema) {
      aliasMap.set(tbl.name.toLowerCase(), tbl);
    }

    const maybeAlias = m[3]?.toLowerCase();
    if (maybeAlias && !reserved.has(maybeAlias)) {
      aliasMap.set(maybeAlias, tbl);
    }
  }
  return aliasMap;
}

function getActiveSchema(): { schema: DatabaseSchemaResponse | null; kind: DatabaseKind } {
  const state = useWorkspaceStore.getState();
  const activeTab = state.tabs.find((t) => t.tabId === state.activeTabId);
  if (!activeTab?.connectionId) return { schema: null, kind: 'Sqlite' };

  const project = state.projects.find((p) => p.id === state.activeProjectId);
  const conn = project?.connections.find((c) => c.id === activeTab.connectionId);
  const kind = conn?.kind ?? 'Sqlite';

  const schema =
    state.schemas[schemaCacheKey(activeTab.connectionId, activeTab.database)] ??
    state.schemas[schemaCacheKey(activeTab.connectionId, conn?.database ?? null)] ??
    state.schemas[schemaCacheKey(activeTab.connectionId, null)] ??
    null;

  return { schema, kind };
}

export function ensureSqlAutocompleteRegistered(monaco: Monaco): void {
  if (registered) return;
  registered = true;

  const provider: monacoNs.languages.CompletionItemProvider = {
    triggerCharacters: ['.', ' '],
    provideCompletionItems(model: monacoNs.editor.ITextModel, position: monacoNs.Position) {
      const { schema, kind } = getActiveSchema();
      const word = model.getWordUntilPosition(position);
      const range: monacoNs.IRange = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endColumn: word.endColumn,
      };

      const linePrefix = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
      const fullSql = model.getValue();
      const objects = schema?.objects ?? [];
      const aliases = extractAliases(fullSql, objects, kind);

      // 1. Dot-triggered completion: `schema.table.`, `alias.`, or `schema.`
      const qualifiedDotMatch = /([\w"`[\]]+)\.([\w"`[\]]+)\.\w*$/.exec(linePrefix);
      if (qualifiedDotMatch && objects.length > 0) {
        const sName = unquoteIdent(qualifiedDotMatch[1]).toLowerCase();
        const tName = unquoteIdent(qualifiedDotMatch[2]).toLowerCase();
        const target = objects.find(
          (t) => t.schema.toLowerCase() === sName && t.name.toLowerCase() === tName
        );
        if (target) {
          return {
            suggestions: target.columns.map((col, idx) => ({
              label: col.name,
              kind: monaco.languages.CompletionItemKind.Field,
              insertText: col.name,
              range,
              sortText: `0_${String(idx).padStart(3, '0')}`,
              detail: `${col.dataType}${col.isPrimaryKey ? ' · PK' : ''}${col.isNullable ? '' : ' · NOT NULL'}`,
              documentation: `Column of ${target.schema}.${target.name}`,
            })),
          };
        }
      }

      const dotMatch = /([\w"`[\]]+)\.\w*$/.exec(linePrefix);
      if (dotMatch && objects.length > 0) {
        const qualifier = unquoteIdent(dotMatch[1]).toLowerCase();
        const target = aliases.get(qualifier) ?? objects.find((t) => t.name.toLowerCase() === qualifier);
        if (target) {
          return {
            suggestions: target.columns.map((col, idx) => ({
              label: col.name,
              kind: monaco.languages.CompletionItemKind.Field,
              insertText: col.name,
              range,
              sortText: `0_${String(idx).padStart(3, '0')}`,
              detail: `${col.dataType}${col.isPrimaryKey ? ' · PK' : ''}${col.isNullable ? '' : ' · NOT NULL'}`,
              documentation: `Column of ${target.schema}.${target.name}`,
            })),
          };
        }

        // Schema prefix completion: `sales.` -> tables in schema `sales`
        const schemaMatches = objects.filter((t) => t.schema.toLowerCase() === qualifier);
        if (schemaMatches.length > 0) {
          return {
            suggestions: schemaMatches.map((obj) => ({
              label: obj.name,
              kind:
                obj.objectType === 'VIEW'
                  ? monaco.languages.CompletionItemKind.Interface
                  : monaco.languages.CompletionItemKind.Struct,
              insertText: obj.name,
              range,
              sortText: `0_${obj.name}`,
              detail: `${obj.objectType} · ${obj.schema} (${obj.columns.length} cols)`,
            })),
          };
        }
      }

      const suggestions: monacoNs.languages.CompletionItem[] = [];
      const inTablePosition = /\b(?:FROM|JOIN|UPDATE|INTO)\s+\w*$/i.test(linePrefix);

      // Count how many schemas share the same table name so duplicate names are always qualified
      const nameCounts = new Map<string, number>();
      for (const obj of objects) {
        const k = obj.name.toLowerCase();
        nameCounts.set(k, (nameCounts.get(k) ?? 0) + 1);
      }

      const defaultSchema = defaultSchemaForKind(kind);

      // 2. Tables & Views (schema-qualified when non-default or ambiguous across schemas)
      for (const obj of objects) {
        const isMultiSchemaDb = kind === 'Postgres' || kind === 'SqlServer' || kind === 'MySql';
        const needsQualification =
          isMultiSchemaDb &&
          Boolean(obj.schema) &&
          ((nameCounts.get(obj.name.toLowerCase()) ?? 0) > 1 ||
            obj.schema.toLowerCase() !== defaultSchema);

        const label = needsQualification ? `${obj.schema}.${obj.name}` : obj.name;
        const insertText = needsQualification
          ? formatQualifiedObject(kind, obj.schema, obj.name)
          : obj.name;

        const colPreview = obj.columns
          .slice(0, 8)
          .map((c) => `${c.name} (${c.dataType})`)
          .join(', ');

        suggestions.push({
          label,
          kind:
            obj.objectType === 'VIEW'
              ? monaco.languages.CompletionItemKind.Interface
              : monaco.languages.CompletionItemKind.Struct,
          insertText,
          range,
          sortText: inTablePosition ? `0_${label}` : `2_${label}`,
          detail: `${obj.objectType} · ${obj.schema} (${obj.columns.length} cols)`,
          documentation: colPreview || undefined,
        });
      }

      // 3. Columns from tables referenced in this query
      if (!inTablePosition && aliases.size > 0) {
        const seenCols = new Set<string>();
        const referencedTables = Array.from(new Set(aliases.values()));
        for (const tbl of referencedTables) {
          for (const col of tbl.columns) {
            const key = `${tbl.schema}.${tbl.name}.${col.name}`;
            if (seenCols.has(key)) continue;
            seenCols.add(key);
            suggestions.push({
              label: col.name,
              kind: monaco.languages.CompletionItemKind.Field,
              insertText: col.name,
              range,
              sortText: `1_${col.name}`,
              detail: `${tbl.schema}.${tbl.name}.${col.name} · ${col.dataType}${col.isPrimaryKey ? ' PK' : ''}`,
            });
          }
        }
      }

      // 4. SQL & Dialect keywords
      const keywords = [...COMMON_KEYWORDS, ...(DIALECT_KEYWORDS[kind] ?? [])];
      for (const kw of keywords) {
        suggestions.push({
          label: kw,
          kind: monaco.languages.CompletionItemKind.Keyword,
          insertText: kw,
          range,
          sortText: `3_${kw}`,
          detail: `${kind} SQL`,
        });
      }

      return { suggestions };
    },
  };

  for (const langId of SQL_DIALECT_LANGUAGE_IDS) {
    monaco.languages.registerCompletionItemProvider(langId, provider);
  }
}
