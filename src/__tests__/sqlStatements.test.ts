import { describe, expect, it } from 'vitest';
import {
  buildExecutableSqlFromStatements,
  findStatementAtLine,
  findStatementAtOffset,
  parseSqlStatements,
  positionToOffset,
} from '../utils/sqlStatements';

describe('sqlStatements (dialect-aware statement parser)', () => {
  it('parses multi-line MySQL temp table script with # comments and backslash escapes', () => {
    const sql = [
      '# Create a temp table; semicolon inside hash comment must be ignored',
      'CREATE TEMPORARY TABLE tmp_example (',
      '    id INT PRIMARY KEY,',
      '    label VARCHAR(50) # inline comment; ignored',
      ');',
      '',
      "INSERT INTO tmp_example (id, label)",
      "VALUES (1, 'Example; # not a comment'), (2, 'It\\'s another');",
      '',
      'SELECT id, label',
      'FROM tmp_example;',
    ].join('\n');

    const stmts = parseSqlStatements(sql, 'MySql');
    expect(stmts).toHaveLength(3);

    expect(stmts[0].startLine).toBe(2);
    expect(stmts[0].endLine).toBe(5);
    expect(stmts[0].sql).toContain('CREATE TEMPORARY TABLE tmp_example');

    expect(stmts[1].startLine).toBe(7);
    expect(stmts[1].endLine).toBe(8);
    expect(stmts[1].sql).toContain("It\\'s another");

    expect(stmts[2].startLine).toBe(10);
    expect(stmts[2].endLine).toBe(11);
    expect(stmts[2].sql).toBe('SELECT id, label\nFROM tmp_example;');

    // Line lookup resolves every line inside a multi-line statement to the whole statement
    expect(findStatementAtLine(stmts, 1)).toBeNull();
    expect(findStatementAtLine(stmts, 3)?.index).toBe(0);
    expect(findStatementAtLine(stmts, 6)).toBeNull();
    expect(findStatementAtLine(stmts, 8)?.index).toBe(1);
    expect(findStatementAtLine(stmts, 11)?.index).toBe(2);
  });

  it('handles MySQL DELIMITER directives for stored procedures', () => {
    const sql = [
      'DELIMITER //',
      'CREATE PROCEDURE bump()',
      'BEGIN',
      '  SELECT 1;',
      '  SELECT 2;',
      'END//',
      'DELIMITER ;',
      'CALL bump();',
    ].join('\n');

    const stmts = parseSqlStatements(sql, 'MySql');
    expect(stmts).toHaveLength(2);
    expect(stmts[0].startLine).toBe(2);
    expect(stmts[0].endLine).toBe(6);
    expect(stmts[0].sql).toContain('SELECT 1;');
    expect(stmts[0].sql).toContain('SELECT 2;');
    expect(stmts[1].sql).toBe('CALL bump();');
  });

  it('handles PostgreSQL dollar-quoted blocks and nested block comments', () => {
    const sql = [
      '/* outer /* nested ; comment */ still comment */',
      'CREATE FUNCTION demo() RETURNS int LANGUAGE plpgsql AS $fn$',
      'BEGIN',
      '  RETURN 42;',
      'END;',
      '$fn$;',
      'SELECT demo();',
    ].join('\n');

    const stmts = parseSqlStatements(sql, 'Postgres');
    expect(stmts).toHaveLength(2);
    expect(stmts[0].startLine).toBe(2);
    expect(stmts[0].endLine).toBe(6);
    expect(stmts[0].sql).toContain('RETURN 42;');
    expect(stmts[1].startLine).toBe(7);
    expect(stmts[1].sql).toBe('SELECT demo();');
  });

  it('handles SQL Server GO batches, bracket identifiers, and BEGIN TRY vs BEGIN TRAN', () => {
    const sql = [
      'BEGIN TRAN;',
      'UPDATE [my;table] SET x = 1;',
      'GO',
      'BEGIN TRY',
      '  SELECT 1;',
      '  SELECT 2;',
      'END TRY',
      'BEGIN CATCH',
      '  SELECT ERROR_MESSAGE();',
      'END CATCH;',
    ].join('\n');

    const stmts = parseSqlStatements(sql, 'SqlServer');
    expect(stmts).toHaveLength(3);
    expect(stmts[0].sql).toBe('BEGIN TRAN;');
    expect(stmts[1].sql).toBe('UPDATE [my;table] SET x = 1;');
    expect(stmts[2].startLine).toBe(4);
    expect(stmts[2].endLine).toBe(10);
    expect(stmts[2].sql).toContain('END CATCH;');
  });

  it('handles SQLite CREATE TRIGGER BEGIN...END without confusing standalone BEGIN TRANSACTION', () => {
    const sql = [
      'BEGIN TRANSACTION;',
      'CREATE TRIGGER trg_x AFTER INSERT ON items',
      'BEGIN',
      '  INSERT INTO log VALUES (NEW.id);',
      'END;',
      'COMMIT;',
    ].join('\n');

    const stmts = parseSqlStatements(sql, 'Sqlite');
    expect(stmts).toHaveLength(3);
    expect(stmts[0].sql).toBe('BEGIN TRANSACTION;');
    expect(stmts[1].startLine).toBe(2);
    expect(stmts[1].endLine).toBe(5);
    expect(stmts[2].sql).toBe('COMMIT;');
  });

  it('handles Firebird q-quoting, EXECUTE BLOCK with DECLARE VARIABLE, and joins selected statements safely', () => {
    const sql = [
      "SELECT q'{semi;colon}' FROM RDB$DATABASE;",
      'SELECT 2 FROM RDB$DATABASE;',
    ].join('\n');

    const stmts = parseSqlStatements(sql, 'Firebird');
    expect(stmts).toHaveLength(2);
    expect(stmts[0].sql).toContain("q'{semi;colon}'");
    expect(buildExecutableSqlFromStatements([stmts[0], stmts[1]], 'Firebird')).toBe(
      "SELECT q'{semi;colon}' FROM RDB$DATABASE;\n\nSELECT 2 FROM RDB$DATABASE;"
    );

    const fbBlock = [
      'EXECUTE BLOCK AS',
      'DECLARE VARIABLE i INT = 1;',
      'BEGIN',
      '  i = i + 1;',
      'END;',
      'SELECT 1 FROM RDB$DATABASE;',
    ].join('\n');
    const fbStmts = parseSqlStatements(fbBlock, 'Firebird');
    expect(fbStmts).toHaveLength(2);
    expect(fbStmts[0].sql).toContain('DECLARE VARIABLE i INT = 1;');
    expect(fbStmts[0].sql).toContain('i = i + 1;');
    expect(fbStmts[1].sql).toBe('SELECT 1 FROM RDB$DATABASE;');
  });

  it('preserves SQL Server GO batch boundaries without splitting same-batch local variables', () => {
    const sql = [
      'DECLARE @n int = 1;',
      'SELECT @n;',
      'GO',
      'SELECT 2;',
    ].join('\n');

    const stmts = parseSqlStatements(sql, 'SqlServer');
    expect(stmts).toHaveLength(3);
    expect(stmts[0].batchIndex).toBe(0);
    expect(stmts[1].batchIndex).toBe(0);
    expect(stmts[2].batchIndex).toBe(1);

    const rebuilt = buildExecutableSqlFromStatements(stmts, 'SqlServer');
    expect(rebuilt).toBe('DECLARE @n int = 1;\n\nSELECT @n;\nGO\nSELECT 2;');
  });

  it('handles MySQL custom delimiters attached directly to keywords such as END$$', () => {
    const sql = [
      'DELIMITER $$',
      'CREATE PROCEDURE p()',
      'BEGIN',
      '  SELECT 1;',
      'END$$',
      'DELIMITER ;',
      'CALL p();',
    ].join('\n');

    const stmts = parseSqlStatements(sql, 'MySql');
    expect(stmts).toHaveLength(2);
    expect(stmts[0].sql).toContain('SELECT 1;');
    expect(stmts[0].sql).toMatch(/END$/);
    expect(stmts[0].sql).not.toContain('DELIMITER');
    expect(stmts[1].sql).toBe('CALL p();');
  });

  it('resolves same-line statements accurately using cursor column offset', () => {
    const sql = 'DELETE FROM scratch; SELECT 1;';
    const stmts = parseSqlStatements(sql, 'Sqlite');
    expect(stmts).toHaveLength(2);

    const colInDelete = positionToOffset(sql, 1, 5);
    expect(findStatementAtOffset(stmts, colInDelete)?.sql).toBe('DELETE FROM scratch;');

    const colInSelect = positionToOffset(sql, 1, 25);
    expect(findStatementAtOffset(stmts, colInSelect)?.sql).toBe('SELECT 1;');
  });
});
