import type { Monaco } from '@monaco-editor/react';
import type * as monacoNs from 'monaco-editor';
import type { DatabaseKind } from '../api/types';

export const SQL_DIALECT_LANGUAGE_IDS = [
  'sql',
  'dbexplorer-mysql',
  'dbexplorer-postgres',
  'dbexplorer-sqlserver',
  'dbexplorer-sqlite',
  'dbexplorer-firebird',
] as const;

export function getMonacoLanguageForKind(kind?: DatabaseKind | null): string {
  switch (kind) {
    case 'MySql':
      return 'dbexplorer-mysql';
    case 'Postgres':
      return 'dbexplorer-postgres';
    case 'SqlServer':
      return 'dbexplorer-sqlserver';
    case 'Sqlite':
      return 'dbexplorer-sqlite';
    case 'Firebird':
      return 'dbexplorer-firebird';
    default:
      return 'sql';
  }
}

export function getDialectDisplayName(kind?: DatabaseKind | null): string {
  switch (kind) {
    case 'MySql':
      return 'MySQL';
    case 'Postgres':
      return 'PostgreSQL';
    case 'SqlServer':
      return 'SQL Server';
    case 'Sqlite':
      return 'SQLite';
    case 'Firebird':
      return 'Firebird';
    default:
      return 'SQL';
  }
}

const COMMON_SQL_KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'AS', 'DISTINCT', 'ALL',
  'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER', 'CROSS', 'NATURAL', 'ON', 'USING',
  'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'NULLS', 'FIRST', 'LAST',
  'UNION', 'INTERSECT', 'EXCEPT', 'WITH', 'RECURSIVE',
  'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'MERGE', 'REPLACE',
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'TABLE', 'TEMPORARY', 'TEMP', 'VIEW',
  'INDEX', 'UNIQUE', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'CONSTRAINT', 'CHECK', 'DEFAULT',
  'IF', 'EXISTS', 'CASCADE', 'RESTRICT', 'DATABASE', 'SCHEMA', 'TRIGGER', 'PROCEDURE', 'FUNCTION',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'BETWEEN', 'LIKE', 'ESCAPE', 'CAST', 'CONVERT',
  'BEGIN', 'START', 'TRANSACTION', 'TRAN', 'WORK', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE',
  'TRUE', 'FALSE', 'UNKNOWN', 'OVER', 'PARTITION', 'WINDOW', 'ROWS', 'RANGE', 'FETCH', 'NEXT', 'ONLY',
  'OFFSET', 'LIMIT', 'EXPLAIN', 'ANALYZE', 'DESCRIBE', 'DESC', 'SHOW', 'USE', 'CALL', 'EXEC', 'EXECUTE',
  'GRANT', 'REVOKE', 'COMMENT', 'COLLATE', 'NOT', 'AUTO_INCREMENT', 'IDENTITY',
];

const DIALECT_EXTRA_KEYWORDS: Record<DatabaseKind, string[]> = {
  MySql: [
    'AUTO_INCREMENT', 'UNSIGNED', 'ZEROFILL', 'ENGINE', 'CHARSET', 'CHARACTER', 'COLLATE',
    'DUPLICATE', 'IGNORE', 'LOW_PRIORITY', 'DELAYED', 'HIGH_PRIORITY', 'STRAIGHT_JOIN',
    'SQL_CALC_FOUND_ROWS', 'DELIMITER', 'DATABASES', 'TABLES', 'COLUMNS', 'STATUS', 'VARIABLES',
    'PROCESSLIST', 'WARNINGS', 'ERRORS', 'REGEXP', 'RLIKE', 'SOUNDS', 'DIV', 'MOD', 'XOR',
    'AUTOCOMMIT', 'DEFINER', 'DETERMINISTIC', 'EVENT', 'LOCK', 'UNLOCK',
  ],
  Postgres: [
    'ILIKE', 'SIMILAR', 'RETURNING', 'CONFLICT', 'DO', 'NOTHING', 'LATERAL', 'MATERIALIZED',
    'CONCURRENTLY', 'SERIAL', 'BIGSERIAL', 'SMALLSERIAL', 'JSONB', 'TIMESTAMPTZ', 'BYTEA',
    'UUID', 'TEXT', 'ARRAY', 'GENERATED', 'ALWAYS', 'STORED', 'VACUUM', 'REINDEX', 'DISCARD',
    'LISTEN', 'NOTIFY', 'UNLISTEN', 'PERFORM', 'LANGUAGE', 'PLPGSQL', 'IMMUTABLE', 'STABLE', 'VOLATILE',
  ],
  SqlServer: [
    'TOP', 'PERCENT', 'TIES', 'GO', 'DECLARE', 'PRINT', 'RETURN', 'TRY', 'CATCH', 'THROW', 'RAISERROR',
    'OUTPUT', 'INSERTED', 'DELETED', 'NOCOUNT', 'NOLOCK', 'ROWLOCK', 'UPDLOCK', 'HOLDLOCK',
    'IDENTITY', 'NVARCHAR', 'NCHAR', 'VARCHAR', 'DATETIME2', 'DATETIMEOFFSET', 'UNIQUEIDENTIFIER',
    'BIT', 'MONEY', 'APPLY', 'PIVOT', 'UNPIVOT', 'OPTION', 'RECOMPILE', 'IMPLICIT_TRANSACTIONS',
    'XACT_ABORT', 'TRANCOUNT', 'DISTRIBUTED',
  ],
  Sqlite: [
    'AUTOINCREMENT', 'PRAGMA', 'WITHOUT', 'ROWID', 'STRICT', 'RETURNING', 'CONFLICT', 'DO', 'NOTHING',
    'DEFERRED', 'IMMEDIATE', 'EXCLUSIVE', 'ATTACH', 'DETACH', 'VACUUM', 'REINDEX', 'GLOB', 'REGEXP',
    'MATCH', 'INDEXED', 'ABORT', 'FAIL', 'IGNORE',
  ],
  Firebird: [
    'FIRST', 'SKIP', 'ROWS', 'TO', 'RETURNING', 'GEN_ID', 'GENERATOR', 'SEQUENCE', 'DOMAIN',
    'BLOB', 'SUB_TYPE', 'SEGMENT', 'COMPUTED', 'POSITION', 'CONTAINING', 'STARTING', 'SIMILAR',
    'RECREATE', 'TERM', 'SUSPEND', 'FOR', 'INTO', 'PLAN', 'EXECUTE', 'BLOCK',
  ],
};

const COMMON_TYPES = [
  'INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'TINYINT', 'MEDIUMINT', 'DECIMAL', 'NUMERIC',
  'FLOAT', 'DOUBLE', 'REAL', 'PRECISION', 'BOOLEAN', 'BOOL', 'CHAR', 'VARCHAR', 'TEXT',
  'CLOB', 'BLOB', 'BINARY', 'VARBINARY', 'DATE', 'TIME', 'DATETIME', 'TIMESTAMP', 'YEAR',
  'JSON', 'JSONB', 'UUID', 'XML', 'ENUM', 'SET',
];

const COMMON_FUNCTIONS = [
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'NULLIF', 'IFNULL', 'ISNULL', 'NVL',
  'LOWER', 'UPPER', 'TRIM', 'LTRIM', 'RTRIM', 'LENGTH', 'CHAR_LENGTH', 'SUBSTRING', 'SUBSTR',
  'CONCAT', 'CONCAT_WS', 'REPLACE', 'INSTR', 'POSITION', 'LEFT', 'RIGHT', 'LPAD', 'RPAD',
  'ABS', 'ROUND', 'FLOOR', 'CEIL', 'CEILING', 'MOD', 'POWER', 'SQRT', 'RAND', 'RANDOM',
  'NOW', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'GETDATE', 'SYSDATETIME',
  'DATE_ADD', 'DATE_SUB', 'DATEDIFF', 'DATEADD', 'EXTRACT', 'DATE_TRUNC', 'STRFTIME',
  'ROW_NUMBER', 'RANK', 'DENSE_RANK', 'NTILE', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE',
  'GROUP_CONCAT', 'STRING_AGG', 'JSON_EXTRACT', 'JSON_OBJECT', 'JSON_ARRAY', 'DATABASE',
  'CURRENT_DATABASE', 'DB_NAME', 'CONNECTION_ID', 'LAST_INSERT_ID', 'SCOPE_IDENTITY',
];

function buildDialectTokensProvider(kind: DatabaseKind): monacoNs.languages.IMonarchLanguage {
  const keywords = Array.from(new Set([...COMMON_SQL_KEYWORDS, ...DIALECT_EXTRA_KEYWORDS[kind]]));

  const commentRules: monacoNs.languages.IMonarchLanguageRule[] = [
    [/--.*$/, 'comment'],
  ];

  if (kind === 'MySql') {
    // MySQL supports `#` single-line comments!
    commentRules.push([/#.*$/, 'comment']);
    // Executable version comments `/*!50000 ... */` vs standard block comments
    commentRules.push([/\/\*!/, 'annotation', '@mysqlExecComment']);
    commentRules.push([/\/\*/, 'comment', '@comment']);
  } else if (kind === 'Postgres' || kind === 'SqlServer' || kind === 'Firebird') {
    commentRules.push([/\/\*/, 'comment', '@nestedComment']);
  } else {
    commentRules.push([/\/\*/, 'comment', '@comment']);
  }

  const stringRules: monacoNs.languages.IMonarchLanguageRule[] = [];
  if (kind === 'Postgres') {
    stringRules.push([/\$([A-Za-z_][A-Za-z0-9_]*)?\$/, { token: 'string', next: '@dollarString.$0' }]);
    stringRules.push([/[eE]'/, 'string', '@escapedSingleString']);
  }
  if (kind === 'Firebird') {
    stringRules.push([/[qQ]'\{/, 'string', '@fbQuoteBrace']);
    stringRules.push([/[qQ]'\[/, 'string', '@fbQuoteBracket']);
    stringRules.push([/[qQ]'\(/, 'string', '@fbQuoteParen']);
    stringRules.push([/[qQ]'</, 'string', '@fbQuoteAngle']);
  }
  if (kind === 'MySql') {
    stringRules.push([/'/, 'string', '@escapedSingleString']);
    stringRules.push([/"/, 'string', '@escapedDoubleString']);
    stringRules.push([/`/, 'identifier.quote', '@backtickIdent']);
  } else {
    stringRules.push([/'/, 'string', '@singleString']);
    stringRules.push([/"/, 'identifier.quote', '@doubleIdent']);
    if (kind === 'Sqlite') {
      stringRules.push([/`/, 'identifier.quote', '@backtickIdent']);
    }
    if (kind === 'SqlServer' || kind === 'Sqlite') {
      stringRules.push([/\[/, 'identifier.quote', '@bracketIdent']);
    }
  }

  const variableRules: monacoNs.languages.IMonarchLanguageRule[] = [];
  if (kind === 'MySql' || kind === 'SqlServer') {
    variableRules.push([/@@[A-Za-z_][A-Za-z0-9_]*/, 'variable.predefined']);
    variableRules.push([/@[A-Za-z_][A-Za-z0-9_$]*/, 'variable']);
  } else if (kind === 'Postgres') {
    variableRules.push([/\$\d+/, 'variable']);
  }

  return {
    defaultToken: '',
    ignoreCase: true,
    keywords,
    typeKeywords: COMMON_TYPES,
    builtinFunctions: COMMON_FUNCTIONS,
    brackets: [
      { open: '[', close: ']', token: 'delimiter.square' },
      { open: '(', close: ')', token: 'delimiter.parenthesis' },
    ],
    tokenizer: {
      root: [
        ...commentRules,
        ...stringRules,
        ...variableRules,
        [/[ \t\r\n]+/, 'white'],
        [/[;,().]/, 'delimiter'],
        [/0[xX][0-9a-fA-F]+/, 'number.hex'],
        [/\d+(\.\d+)?([eE][+-]?\d+)?/, 'number'],
        [/[<>!=]+|[+\-*/%&|^~:=]/, 'operator'],
        [
          /[A-Za-z_][A-Za-z0-9_$]*/,
          {
            cases: {
              '@keywords': 'keyword',
              '@typeKeywords': 'type',
              '@builtinFunctions': 'predefined',
              '@default': 'identifier',
            },
          },
        ],
      ],
      comment: [
        [/[^/*]+/, 'comment'],
        [/\*\//, 'comment', '@pop'],
        [/[/*]/, 'comment'],
      ],
      nestedComment: [
        [/[^/*]+/, 'comment'],
        [/\/\*/, 'comment', '@push'],
        [/\*\//, 'comment', '@pop'],
        [/[/*]/, 'comment'],
      ],
      mysqlExecComment: [
        [/[^/*]+/, 'annotation'],
        [/\*\//, 'annotation', '@pop'],
        [/[/*]/, 'annotation'],
      ],
      singleString: [
        [/''/, 'string.escape'],
        [/'/, 'string', '@pop'],
        [/[^']+/, 'string'],
      ],
      escapedSingleString: [
        [/\\./, 'string.escape'],
        [/''/, 'string.escape'],
        [/'/, 'string', '@pop'],
        [/[^'\\]+/, 'string'],
      ],
      escapedDoubleString: [
        [/\\./, 'string.escape'],
        [/""/, 'string.escape'],
        [/"/, 'string', '@pop'],
        [/[^"\\]+/, 'string'],
      ],
      doubleIdent: [
        [/""/, 'identifier.quote'],
        [/"/, 'identifier.quote', '@pop'],
        [/[^"]+/, 'identifier.quote'],
      ],
      backtickIdent: [
        [/``/, 'identifier.quote'],
        [/`/, 'identifier.quote', '@pop'],
        [/[^`]+/, 'identifier.quote'],
      ],
      bracketIdent: [
        [/\]\]/, 'identifier.quote'],
        [/\]/, 'identifier.quote', '@pop'],
        [/[^\]]+/, 'identifier.quote'],
      ],
      dollarString: [
        [
          /\$([A-Za-z_][A-Za-z0-9_]*)?\$/,
          {
            cases: {
              '$0==$S2': { token: 'string', next: '@pop' },
              '@default': 'string',
            },
          },
        ],
        [/[^$]+/, 'string'],
        [/\$/, 'string'],
      ],
      fbQuoteBrace: [
        [/\}'/, 'string', '@pop'],
        [/[^}]+/, 'string'],
        [/\}/, 'string'],
      ],
      fbQuoteBracket: [
        [/\]'/, 'string', '@pop'],
        [/[^\]]+/, 'string'],
        [/\]/, 'string'],
      ],
      fbQuoteParen: [
        [/\)'/, 'string', '@pop'],
        [/[^)]+/, 'string'],
        [/\)/, 'string'],
      ],
      fbQuoteAngle: [
        [/>'/, 'string', '@pop'],
        [/[^>]+/, 'string'],
        [/>/, 'string'],
      ],
    },
  };
}

let dialectsRegistered = false;

export function ensureSqlDialectsRegistered(monaco: Monaco): void {
  if (dialectsRegistered) return;
  dialectsRegistered = true;

  const kinds: DatabaseKind[] = ['MySql', 'Postgres', 'SqlServer', 'Sqlite', 'Firebird'];
  for (const kind of kinds) {
    const langId = getMonacoLanguageForKind(kind);
    monaco.languages.register({ id: langId });
    monaco.languages.setMonarchTokensProvider(langId, buildDialectTokensProvider(kind));
    monaco.languages.setLanguageConfiguration(langId, {
      comments: {
        lineComment: '--',
        blockComment: ['/*', '*/'],
      },
      brackets: [
        ['(', ')'],
        ...(kind === 'SqlServer' || kind === 'Sqlite' ? ([['[', ']']] as [string, string][]) : []),
      ],
      autoClosingPairs: [
        { open: '(', close: ')' },
        { open: "'", close: "'", notIn: ['string'] },
        { open: '"', close: '"', notIn: ['string'] },
        ...(kind === 'MySql' || kind === 'Sqlite' ? [{ open: '`', close: '`', notIn: ['string'] }] : []),
        ...(kind === 'SqlServer' || kind === 'Sqlite' ? [{ open: '[', close: ']', notIn: ['string'] }] : []),
      ],
      surroundingPairs: [
        { open: '(', close: ')' },
        { open: "'", close: "'" },
        { open: '"', close: '"' },
        ...(kind === 'MySql' || kind === 'Sqlite' ? [{ open: '`', close: '`' }] : []),
        ...(kind === 'SqlServer' || kind === 'Sqlite' ? [{ open: '[', close: ']' }] : []),
      ],
    });
  }
}
