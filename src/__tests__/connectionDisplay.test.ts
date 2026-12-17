import { describe, expect, it } from 'vitest';
import type { ConnectionConfig } from '../api/types';
import {
  formatCompactEnvironment,
  formatConnectionEndpoint,
  formatConnectionTooltip,
  formatShortKind,
} from '../utils/connectionDisplay';

function makeConn(overrides: Partial<ConnectionConfig>): ConnectionConfig {
  return {
    id: 'conn_1',
    name: 'Test Conn',
    kind: 'SqlServer',
    ...overrides,
  };
}

describe('connectionDisplay', () => {
  it('formats concise dialect labels and compact environment tags', () => {
    expect(formatShortKind('SqlServer')).toBe('SQL Server');
    expect(formatShortKind('Postgres')).toBe('Postgres');
    expect(formatShortKind('MySql')).toBe('MySQL');
    expect(formatShortKind('Sqlite')).toBe('SQLite');
    expect(formatShortKind('Firebird')).toBe('Firebird');

    expect(formatCompactEnvironment('Development')?.label).toBe('Dev');
    expect(formatCompactEnvironment('Staging')?.label).toBe('Stage');
    expect(formatCompactEnvironment('Production')?.label).toBe('Prod');
    expect(formatCompactEnvironment('Test')?.label).toBe('Test');
    expect(formatCompactEnvironment('Unspecified')).toBeNull();
    expect(formatCompactEnvironment(undefined)).toBeNull();
  });

  it('formats concise connection endpoints without repeating the connection name', () => {
    expect(
      formatConnectionEndpoint(
        makeConn({ name: 'Kardevsql01', kind: 'SqlServer', host: 'kardevsql01', database: 'InvoiceReview_Test' })
      )
    ).toBe('InvoiceReview_Test');

    expect(
      formatConnectionEndpoint(
        makeConn({ name: 'Kardevsql01', kind: 'SqlServer', host: 'kardevsql01', sqlServerAuthMode: 'WindowsIntegrated' })
      )
    ).toBe('Win Auth');

    expect(
      formatConnectionEndpoint(
        makeConn({ name: 'Analytics', kind: 'Postgres', host: 'pg.internal', port: 5433, database: 'warehouse' })
      )
    ).toBe('pg.internal:5433/warehouse');

    expect(
      formatConnectionEndpoint(
        makeConn({ name: 'Analytics', kind: 'Postgres', host: 'pg.internal', port: 5432, database: 'warehouse' })
      )
    ).toBe('pg.internal/warehouse');

    expect(
      formatConnectionEndpoint(
        makeConn({ name: 'Sample Store', kind: 'Sqlite', filePath: 'C:\\data\\sample-store.sqlite' })
      )
    ).toBe('sample-store.sqlite');

    expect(
      formatConnectionEndpoint(
        makeConn({ name: 'Fishbowl Prod', kind: 'Firebird', host: 'fb-prod', filePath: 'C:\\fb\\fishbowl.fdb' })
      )
    ).toBe('fb-prod/fishbowl.fdb');
  });

  it('builds a multi-line tooltip with full connection metadata', () => {
    const tip = formatConnectionTooltip(
      makeConn({
        name: 'Kardevsql01',
        kind: 'SqlServer',
        environment: 'Development',
        readOnly: true,
        host: 'kardevsql01.corp',
        port: 1433,
        database: 'InvoiceReview_Test',
        sqlServerAuthMode: 'WindowsIntegrated',
        sshProfileId: 'ssh_1',
      }),
      'Bastion'
    );

    expect(tip).toContain('Kardevsql01 (SQL Server)');
    expect(tip).toContain('Development · Read-only');
    expect(tip).toContain('Host: kardevsql01.corp:1433');
    expect(tip).toContain('Database: InvoiceReview_Test');
    expect(tip).toContain('Auth: Windows Integrated');
    expect(tip).toContain('SSH Tunnel: Bastion');
  });
});
