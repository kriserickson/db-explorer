import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectManifest } from '../api/types';

vi.mock('../api/client', async (importOriginal) => ({
  EngineError: (await importOriginal<typeof import('../api/client')>()).EngineError,
  api: {
    listProjects: vi.fn(),
    updateProject: vi.fn(),
    upsertConnection: vi.fn(),
    executeQuery: vi.fn(),
    sessionTransaction: vi.fn(),
    closeSession: vi.fn().mockResolvedValue({ closed: true }),
    addAzureFirewallRule: vi.fn(),
    getAiSettings: vi.fn().mockResolvedValue(null),
    getSqlFile: vi.fn(),
    createSqlFile: vi.fn(),
    deleteSqlFile: vi.fn(),
    inspectExternalSqlFile: vi.fn(),
    registerExistingProjectFile: vi.fn(),
    saveExternalSqlFile: vi.fn(),
    listDatabases: vi.fn().mockResolvedValue({ connectionId: 'c1', kind: 'Sqlite', databases: ['main'] }),
    getSchema: vi.fn().mockResolvedValue({ connectionId: 'c1', kind: 'Sqlite', databaseName: 'main', refreshedAt: '', objects: [] }),
    listQueryRuns: vi.fn().mockResolvedValue([]),
    createCheckpoint: vi.fn().mockResolvedValue({ id: 99 }),
  },
}));

import { api, EngineError } from '../api/client';
import { filterOutboundTurns } from '../components/AiChatPanel';
import { buildSqlFileTree } from '../components/Sidebar';
import { useDialogStore } from '../store/useDialogStore';
import { stagedResultKey, useWorkspaceStore } from '../store/useWorkspaceStore';
import { getVisibleDatabases, isSystemDatabase } from '../utils/databaseVisibility';
import { runEditorQuery } from '../utils/runEditorQuery';

const projA: ProjectManifest = {
  id: 'proj_a',
  name: 'Project A',
  rootPath: '/a',
  files: [
    { id: 'f1', displayName: 'File 1', relativePath: 'queries/f1.sql', tags: [], updatedAt: '' },
    { id: 'f2', displayName: 'File 2', relativePath: 'queries/f2.sql', tags: [], updatedAt: '' },
  ],
  connections: [{ id: 'c1', name: 'Conn A', kind: 'Sqlite', filePath: '/a/a.sqlite' }],
  sshProfiles: [],
};

const projB: ProjectManifest = {
  id: 'proj_b',
  name: 'Project B',
  rootPath: '/b',
  files: [],
  connections: [],
  sshProfiles: [],
};

describe('useWorkspaceStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useWorkspaceStore.setState({
      projects: [projA, projB],
      activeProjectId: null,
      tabs: [],
      activeTabId: null,
      tabsByProject: {},
      activeTabIdByProject: {},
      databasesByConn: {},
      schemas: {},
      queryRuns: [],
      showProjectModal: false,
      showConnectionModal: false,
      showSshModal: false,
      bootstrapCompleted: false,
      engineError: null,
    });
  });

  it('runs gutter-selected statements directly and prompts for complete statement vs all when none selected', async () => {
    const sql = [
      'CREATE TEMPORARY TABLE tmp_example (',
      '  id INT PRIMARY KEY,',
      '  label VARCHAR(50)',
      ');',
      '',
      'INSERT INTO tmp_example (id, label)',
      "VALUES (1, 'Example');",
      '',
      'SELECT id, label',
      'FROM tmp_example;',
    ].join('\n');

    useWorkspaceStore.setState({ activeProjectId: 'proj_a' });
    useWorkspaceStore.getState().openScratchTab({ content: sql, connectionId: 'c1' });
    const { activeTabId } = useWorkspaceStore.getState();
    if (!activeTabId) throw new Error('Expected an active scratch tab');

    const model = { getValue: () => sql };
    const editor = {
      getModel: () => model,
      getPosition: () => ({ lineNumber: 7 }), // Second line of the multi-line INSERT statement
      focus: vi.fn(),
    } as unknown as Parameters<typeof runEditorQuery>[0];

    vi.mocked(api.executeQuery).mockResolvedValue({
      queryId: 'q1',
      columns: [],
      rows: [],
      rowsAffected: 0,
      durationMs: 1,
      truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
    });

    // 1. With NO gutter selection, prompts Run Current Statement (complete multi-line INSERT) vs Run All Statements (3)
    const runPrompt = runEditorQuery(editor, activeTabId);
    const dialog = useDialogStore.getState().active;
    expect(api.executeQuery).not.toHaveBeenCalled();
    if (dialog?.kind !== 'choice') throw new Error('Expected a statement scope choice dialog');
    expect(dialog.options.choices.map((o) => o.label)).toEqual([
      'Run All Statements (3)',
      'Run Current Statement',
    ]);
    useDialogStore.getState().close();
    dialog.resolve('current');
    await runPrompt;

    expect(api.executeQuery).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.executeQuery).mock.calls[0][2]).toBe(
      "INSERT INTO tmp_example (id, label)\nVALUES (1, 'Example');"
    );

    // 2. Cancel runs nothing
    vi.mocked(api.executeQuery).mockClear();
    const runCancel = runEditorQuery(editor, activeTabId);
    const cancelDlg = useDialogStore.getState().active;
    if (cancelDlg?.kind !== 'choice') throw new Error('Expected choice dialog');
    useDialogStore.getState().close();
    cancelDlg.resolve(null);
    await runCancel;
    expect(api.executeQuery).not.toHaveBeenCalled();

    // 3. Selecting statements 0 and 2 in the gutter runs them directly with NO dialog
    useWorkspaceStore.getState().toggleTabStatementSelection(activeTabId, 0);
    useWorkspaceStore.getState().toggleTabStatementSelection(activeTabId, 2);
    await runEditorQuery(editor, activeTabId);
    expect(useDialogStore.getState().active).toBeNull();
    expect(api.executeQuery).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.executeQuery).mock.calls[0][2]).toBe(
      'CREATE TEMPORARY TABLE tmp_example (\n  id INT PRIMARY KEY,\n  label VARCHAR(50)\n);\n\nSELECT id, label\nFROM tmp_example;'
    );
  });

  it('tracks persistent session transactions, syncs live database, and warns before closing uncommitted tab', async () => {
    useWorkspaceStore.setState({ activeProjectId: 'proj_a' });
    useWorkspaceStore.getState().openScratchTab({ content: 'SELECT 1;', connectionId: 'c1', database: 'budget' });
    const tab = useWorkspaceStore.getState().tabs[0];
    expect(tab.sessionId).toBeTruthy();

    vi.mocked(api.sessionTransaction).mockResolvedValueOnce({
      session: {
        sessionId: tab.sessionId!,
        projectId: 'proj_a',
        connectionId: 'c1',
        kind: 'Sqlite',
        database: 'budget',
        isOpen: true,
        inTransaction: true,
        transactionAborted: false,
        autoCommit: true,
        transactionDepth: 1,
      },
    });

    await useWorkspaceStore.getState().executeTabTransactionAction('begin');
    expect(useWorkspaceStore.getState().tabs[0].sessionStatus?.inTransaction).toBe(true);

    // Closing a tab with an active transaction asks confirmation and closes backend session on confirm
    const closePromise = useWorkspaceStore.getState().closeTab(tab.tabId);
    const confirmDlg = useDialogStore.getState().active;
    expect(confirmDlg?.kind).toBe('confirm');
    if (confirmDlg?.kind === 'confirm') {
      expect(confirmDlg.options.title).toMatch(/Uncommitted Transaction/i);
      useDialogStore.getState().close();
      confirmDlg.resolve(true);
    }
    await closePromise;
    expect(api.closeSession).toHaveBeenCalledWith(tab.sessionId);
    expect(useWorkspaceStore.getState().tabs).toHaveLength(0);
  });

  it('keeps off-target history runs out of the active tab live session and binds refreshes off-target', async () => {
    useWorkspaceStore.setState({ activeProjectId: 'proj_a' });
    useWorkspaceStore.getState().openScratchTab({ content: 'SELECT 1;', connectionId: 'c1', database: 'db_a' });
    const tab = useWorkspaceStore.getState().tabs[0];

    // Simulate active open transaction on connection c1 / db_a
    const txSession = {
      sessionId: tab.sessionId!,
      projectId: 'proj_a',
      connectionId: 'c1',
      kind: 'Sqlite' as const,
      database: 'db_a',
      isOpen: true,
      inTransaction: true,
      transactionAborted: false,
      autoCommit: true,
      transactionDepth: 1,
    };
    useWorkspaceStore.getState().updateTabSessionStatus('proj_a', tab.tabId, txSession);

    vi.mocked(api.executeQuery).mockResolvedValueOnce({
      queryId: 'q_off',
      columns: [{ ordinal: 0, name: 'x', dataTypeName: 'INT', isKey: false, isUnique: false, isReadOnly: true, isAutoIncrement: false, allowDbNull: false }],
      rows: [[1]],
      rowsAffected: 0,
      durationMs: 2,
      truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
      safeToRefresh: true,
      canPageAndSort: true,
      page: 1,
      pageSize: 100,
      hasMore: true,
    });

    // Run a history query targeting a DIFFERENT connection ('c2') while tab holds open tx on 'c1'
    await useWorkspaceStore.getState().runActiveQuery('SELECT 99;', { connectionId: 'c2', database: 'db_b' });

    // Must NOT pass tab's sessionId (must use ephemeral sessionId: null)
    expect(api.executeQuery).toHaveBeenLastCalledWith(
      'proj_a',
      'c2',
      'SELECT 99;',
      null,
      'db_b',
      expect.any(String),
      expect.objectContaining({ sessionId: null })
    );
    // Active tab's sessionStatus and database must remain untouched on c1 / db_a!
    const afterOffTarget = useWorkspaceStore.getState().tabs[0];
    expect(afterOffTarget.sessionStatus?.inTransaction).toBe(true);
    expect(afterOffTarget.sessionStatus?.connectionId).toBe('c1');
    expect(afterOffTarget.database).toBe('db_a');
    expect(afterOffTarget.resultTarget?.sessionId).toBeNull();

    // Paging that off-target result must also stay off-target (sessionId: null)
    vi.mocked(api.executeQuery).mockResolvedValueOnce({
      queryId: 'q_off_2',
      columns: [],
      rows: [],
      rowsAffected: 0,
      durationMs: 2,
      truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
      safeToRefresh: true,
      canPageAndSort: true,
      page: 2,
      pageSize: 100,
    });
    await useWorkspaceStore.getState().goToResultPage(2);
    expect(api.executeQuery).toHaveBeenLastCalledWith(
      'proj_a',
      'c2',
      'SELECT 99;',
      null,
      'db_b',
      expect.any(String),
      expect.objectContaining({ page: 2, sessionId: null })
    );
  });

  it('uses cursor column to resolve Run Current Statement when multiple statements share one line', async () => {
    const sql = 'DELETE FROM scratch; SELECT 1;';
    useWorkspaceStore.setState({ activeProjectId: 'proj_a' });
    useWorkspaceStore.getState().openScratchTab({ content: sql, connectionId: 'c1' });
    const { activeTabId } = useWorkspaceStore.getState();
    if (!activeTabId) throw new Error('Expected active tab');

    const model = { getValue: () => sql };
    const editor = {
      getModel: () => model,
      getPosition: () => ({ lineNumber: 1, column: 25 }), // Inside `SELECT 1;`
      focus: vi.fn(),
    } as unknown as Parameters<typeof runEditorQuery>[0];

    vi.mocked(api.executeQuery).mockResolvedValueOnce({
      queryId: 'q_sel',
      columns: [],
      rows: [],
      rowsAffected: 0,
      durationMs: 1,
      truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
    });

    const runPromise = runEditorQuery(editor, activeTabId);
    const dlg = useDialogStore.getState().active;
    if (dlg?.kind !== 'choice') throw new Error('Expected choice dialog');
    useDialogStore.getState().close();
    dlg.resolve('current');
    await runPromise;

    expect(api.executeQuery).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.executeQuery).mock.calls[0][2]).toBe('SELECT 1;');
  });

  it('preserves unsaved scratch consoles across project switches', async () => {
    vi.mocked(api.getSqlFile).mockResolvedValueOnce({ file: projA.files[0], content: 'SELECT 1;' });
    await useWorkspaceStore.getState().selectProject('proj_a');

    useWorkspaceStore.getState().openScratchTab({ title: 'My Scratch', content: 'SELECT 42;' });
    useWorkspaceStore.getState().setActiveTabContent('SELECT 999;');

    await useWorkspaceStore.getState().selectProject('proj_b');
    expect(useWorkspaceStore.getState().activeProjectId).toBe('proj_b');

    await useWorkspaceStore.getState().selectProject('proj_a');
    const restored = useWorkspaceStore.getState().tabs.find((t) => t.title === 'My Scratch');
    expect(restored?.content).toBe('SELECT 999;');
    expect(restored?.isDirty).toBe(true);
  });

  it('deduplicates concurrent openFile calls for the same closed file', async () => {
    let resolveFile!: (val: { file: typeof projA.files[1]; content: string }) => void;
    const pending = new Promise<{ file: typeof projA.files[1]; content: string }>((r) => {
      resolveFile = r;
    });
    vi.mocked(api.getSqlFile).mockReturnValue(pending);

    useWorkspaceStore.setState({ activeProjectId: 'proj_a', tabs: [], activeTabId: null });
    const p1 = useWorkspaceStore.getState().openFile('proj_a', 'f2');
    const p2 = useWorkspaceStore.getState().openFile('proj_a', 'f2');
    resolveFile({ file: projA.files[1], content: 'SELECT 2;' });
    await Promise.all([p1, p2]);

    const matching = useWorkspaceStore.getState().tabs.filter((t) => t.fileId === 'f2');
    expect(matching).toHaveLength(1);
  });

  it('reuses an exact table console and scopes reuse to its connection and database', async () => {
    useWorkspaceStore.setState({ activeProjectId: projA.id });
    vi.mocked(api.executeQuery).mockResolvedValue({
      queryId: 'result1', columns: [], rows: [], rowsAffected: 0, durationMs: 1, truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
    });
    const { openTableRows, openScratchTab, setActiveTabContent } = useWorkspaceStore.getState();
    const connection = projA.connections[0];
    await Promise.all([
      openTableRows(connection, 'database A', '', 'items'),
      openTableRows(connection, 'database A', '', 'items'),
    ]);
    const exactTabId = useWorkspaceStore.getState().activeTabId;
    expect(useWorkspaceStore.getState().tabs).toHaveLength(1);
    expect(api.executeQuery).toHaveBeenCalledTimes(1);

    openScratchTab();
    await openTableRows(connection, 'database A', '', 'items');
    expect(useWorkspaceStore.getState().activeTabId).toBe(exactTabId);
    expect(api.executeQuery).toHaveBeenCalledTimes(1);

    setActiveTabContent('SELECT * FROM "items" WHERE 1=0;');
    await openTableRows(connection, 'database A', '', 'items');
    await openTableRows(connection, 'database B', '', 'items');
    expect(useWorkspaceStore.getState().tabs).toHaveLength(4);
    expect(api.executeQuery).toHaveBeenCalledTimes(3);
    expect(useWorkspaceStore.getState().tabs.find((tab) => tab.tabId === exactTabId)?.content)
      .toBe('SELECT * FROM "items" WHERE 1=0;');
  });

  it('retries a firewall-blocked query with a fresh run ID after user approval', async () => {
    useWorkspaceStore.setState({ activeProjectId: projA.id });
    const result = {
      queryId: 'result2', columns: [], rows: [], rowsAffected: 0, durationMs: 1, truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
    };
    vi.mocked(api.executeQuery)
      .mockResolvedValueOnce({
        ...result, error: 'IP blocked',
        azureFirewall: { ticket: 'ticket', ipAddress: '192.0.2.10', server: 'test.database.windows.net', subscription: 'Test' },
      })
      .mockResolvedValueOnce(result);
    vi.mocked(api.addAzureFirewallRule).mockResolvedValueOnce(undefined);

    const store = useWorkspaceStore.getState();
    store.openScratchTab({ connectionId: projA.connections[0].id, content: 'SELECT 1;' });
    const execution = store.runActiveQuery();
    await Promise.resolve();
    const dialog = useDialogStore.getState().active;
    expect(dialog?.kind).toBe('confirm');
    if (dialog?.kind === 'confirm') dialog.resolve(true);
    useDialogStore.getState().close();
    await execution;

    expect(api.addAzureFirewallRule).toHaveBeenCalledWith('ticket');
    const [[, , , , , firstId], [, , , , , secondId]] = vi.mocked(api.executeQuery).mock.calls;
    expect(firstId).not.toEqual(secondId);
    expect(useWorkspaceStore.getState().tabs[0].queryResult).toEqual(result);
  });

  it('refreshes the schema for generated DDL but skips subsequent SELECTs in that console', async () => {
    useWorkspaceStore.setState({ activeProjectId: projA.id });
    vi.mocked(api.executeQuery).mockResolvedValue({
      queryId: 'ddl-result', columns: [], rows: [], rowsAffected: 0, durationMs: 1, truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
    });
    const store = useWorkspaceStore.getState();
    store.openScratchTab({
      connectionId: projA.connections[0].id,
      content: '-- Review the generated statement\nCREATE TABLE widgets (id INTEGER PRIMARY KEY);',
      refreshSchemaAfterRun: true,
    });
    vi.mocked(api.getSchema).mockClear();
    await store.runActiveQuery();
    expect(api.getSchema).toHaveBeenCalledWith(projA.id, projA.connections[0].id, true, null);

    vi.mocked(api.getSchema).mockClear();
    store.setActiveTabContent('SELECT * FROM widgets;');
    await store.runActiveQuery();
    expect(api.getSchema).not.toHaveBeenCalled();
  });

  it('recovers an Azure firewall rejection while opening a persistent session for a transaction', async () => {
    useWorkspaceStore.setState({ activeProjectId: projA.id });
    const store = useWorkspaceStore.getState();
    const connection = projA.connections[0];
    store.openScratchTab({ connectionId: connection.id });
    const sessionId = useWorkspaceStore.getState().tabs[0].sessionId!;
    vi.mocked(api.sessionTransaction)
      .mockRejectedValueOnce(new EngineError('IP blocked', {
        ticket: 'tx-ticket', ipAddress: '192.0.2.11', server: 'test.database.windows.net', subscription: 'Test',
      }))
      .mockResolvedValueOnce({ session: {
        sessionId, projectId: projA.id, connectionId: connection.id, kind: connection.kind, database: null,
        isOpen: true, inTransaction: true, transactionAborted: false, autoCommit: true, transactionDepth: 1,
      } });
    vi.mocked(api.addAzureFirewallRule).mockResolvedValueOnce(undefined);
    const transaction = store.executeTabTransactionAction('begin');
    await Promise.resolve();
    const dialog = useDialogStore.getState().active;
    expect(dialog?.kind).toBe('confirm');
    if (dialog?.kind === 'confirm') dialog.resolve(true);
    useDialogStore.getState().close();
    await transaction;

    expect(api.addAzureFirewallRule).toHaveBeenCalledWith('tx-ticket');
    expect(vi.mocked(api.sessionTransaction).mock.calls.map(([id]) => id)).toEqual([sessionId, sessionId]);
    expect(useWorkspaceStore.getState().tabs[0].sessionStatus?.inTransaction).toBe(true);
  });

  it('preserves staged changes across result-set tabs and blocks staging while executing', () => {
    useWorkspaceStore.setState({
      activeProjectId: 'proj_a',
      activeTabId: 't1',
      tabs: [
        {
          tabId: 't1',
          fileId: 'f1',
          title: 'File 1',
          content: 'SELECT 1;',
          savedContent: 'SELECT 1;',
          isDirty: false,
          connectionId: 'c1',
          database: 'main',
          isExecuting: false,
          activeQueryId: 'q1',
          queryResult: null,
          resultTarget: { projectId: 'proj_a', connectionId: 'c1', database: 'main', sql: 'SELECT 1;', queryId: 'q1', safeToRefresh: true },
          resultStale: false,
          activeResultSetIndex: 0,
          stagedByResult: {},
        },
      ],
    });

    // Stage delete on Result 0, switch to Result 1, switch back -> Result 0 delete preserved
    useWorkspaceStore.getState().togglePendingDeleteRow(0);
    useWorkspaceStore.getState().setActiveResultSetIndex(1);
    useWorkspaceStore.getState().setActiveResultSetIndex(0);

    const key0 = stagedResultKey('q1', 0);
    expect(useWorkspaceStore.getState().tabs[0].stagedByResult[key0]?.deletes).toEqual([0]);

    // While executing a replacement query, staging is blocked
    useWorkspaceStore.setState((s) => ({
      tabs: s.tabs.map((t) => ({ ...t, isExecuting: true })),
    }));
    useWorkspaceStore.getState().togglePendingDeleteRow(1);
    expect(useWorkspaceStore.getState().tabs[0].stagedByResult[key0]?.deletes).toEqual([0]);
  });

  it('deleteFile updates latest tab state without overwriting concurrent typing in another tab', async () => {
    let resolveDel!: () => void;
    vi.mocked(api.deleteSqlFile).mockReturnValue(new Promise<void>((r) => { resolveDel = r; }));
    vi.mocked(api.listProjects).mockResolvedValue([{ ...projA, files: [projA.files[1]] }, projB]);

    useWorkspaceStore.setState({
      activeProjectId: 'proj_a',
      activeTabId: 'tab_f2',
      tabs: [
        {
          tabId: 'tab_f1', fileId: 'f1', title: 'File 1', content: 'SELECT 1;', savedContent: 'SELECT 1;',
          isDirty: false, connectionId: 'c1', database: null, isExecuting: false, activeQueryId: null,
          queryResult: null, resultTarget: null, resultStale: false, activeResultSetIndex: 0, stagedByResult: {},
        },
        {
          tabId: 'tab_f2', fileId: 'f2', title: 'File 2', content: 'SELECT 2;', savedContent: 'SELECT 2;',
          isDirty: false, connectionId: 'c1', database: null, isExecuting: false, activeQueryId: null,
          queryResult: null, resultTarget: null, resultStale: false, activeResultSetIndex: 0, stagedByResult: {},
        },
      ],
    });

    const delPromise = useWorkspaceStore.getState().deleteFile('f1', false);
    // User types into File 2 while File 1 deletion is in-flight
    useWorkspaceStore.getState().setActiveTabContent('SELECT 222;');
    resolveDel();
    await delPromise;

    const tabs = useWorkspaceStore.getState().tabs;
    expect(tabs).toHaveLength(1);
    expect(tabs[0].tabId).toBe('tab_f2');
    expect(tabs[0].content).toBe('SELECT 222;');
  });

  it('applyAiSqlToTab preserves buffer when checkpoint creation fails or buffer changes mid-checkpoint', async () => {
    useWorkspaceStore.setState({
      activeProjectId: 'proj_a',
      activeTabId: 'tab_f1',
      tabs: [
        {
          tabId: 'tab_f1', fileId: 'f1', title: 'File 1', content: 'SELECT 1;', savedContent: 'SELECT 1;',
          isDirty: false, connectionId: 'c1', database: null, isExecuting: false, activeQueryId: null,
          queryResult: null, resultTarget: null, resultStale: false, activeResultSetIndex: 0, stagedByResult: {},
        },
      ],
    });

    // 1. Checkpoint failure must abort and keep existing content intact
    vi.mocked(api.createCheckpoint).mockRejectedValueOnce(new Error('disk full'));
    const okFail = await useWorkspaceStore.getState().applyAiSqlToTab('proj_a', 'tab_f1', 'SELECT 999;');
    expect(okFail).toBe(false);
    expect(useWorkspaceStore.getState().tabs[0].content).toBe('SELECT 1;');
    expect(useWorkspaceStore.getState().statusMessage).toMatch(/checkpoint failed/i);

    // 2. Concurrent user edit while checkpoint is in-flight must abort apply
    let resolveCkpt!: () => void;
    vi.mocked(api.createCheckpoint).mockReturnValueOnce(new Promise<any>((r) => { resolveCkpt = () => r({ id: 100 }); }));
    const applyPromise = useWorkspaceStore.getState().applyAiSqlToTab('proj_a', 'tab_f1', 'SELECT 999;');
    useWorkspaceStore.getState().setActiveTabContent('SELECT user_edit;');
    resolveCkpt();
    const okRace = await applyPromise;
    expect(okRace).toBe(false);
    expect(useWorkspaceStore.getState().tabs[0].content).toBe('SELECT user_edit;');
    expect(useWorkspaceStore.getState().statusMessage).toMatch(/Editor changed/i);

    // 3. Clean apply succeeds when checkpoint resolves and buffer is unchanged
    vi.mocked(api.createCheckpoint).mockResolvedValueOnce({ id: 101 } as any);
    const okClean = await useWorkspaceStore.getState().applyAiSqlToTab('proj_a', 'tab_f1', 'SELECT ai_applied;');
    expect(okClean).toBe(true);
    expect(useWorkspaceStore.getState().tabs[0].content).toBe('SELECT ai_applied;');
  });

  it('filterOutboundTurns excludes higher-tier diagnostic and sampling turns when exposure mode is lowered', () => {
    const turns = [
      { id: '1', role: 'user' as const, content: 'schema question', tier: 'SchemaOnly' as const },
      { id: '2', role: 'assistant' as const, content: 'schema answer', tier: 'SchemaOnly' as const },
      { id: '3', role: 'user' as const, content: 'fix this error', tier: 'SchemaAndDiagnostics' as const },
      { id: '4', role: 'assistant' as const, content: 'sampled rows: alice@example.com', tier: 'ReadOnlySampling' as const },
    ];

    expect(filterOutboundTurns(turns, 'SchemaOnly').map((t) => t.content)).toEqual(['schema question', 'schema answer']);
    expect(filterOutboundTurns(turns, 'SchemaAndDiagnostics').map((t) => t.content)).toEqual(['schema question', 'schema answer', 'fix this error']);
    expect(filterOutboundTurns(turns, 'ReadOnlySampling').map((t) => t.content)).toEqual([
      'schema question',
      'schema answer',
      'fix this error',
      'sampled rows: alice@example.com',
    ]);
  });

  it('buildSqlFileTree organizes SQL files into sorted collapsible folder explorer tree', () => {
    const tree = buildSqlFileTree([
      { id: '1', displayName: 'Revenue', relativePath: 'queries/revenue.sql', tags: [], updatedAt: '' },
      { id: '2', displayName: 'Select 1', relativePath: 'queries/sysadmin/select-1.sql', folder: 'sysadmin', tags: [], updatedAt: '' },
      { id: '3', displayName: 'Active', relativePath: 'queries/active.sql', tags: [], updatedAt: '' },
    ]);

    expect(tree).toHaveLength(1);
    const queriesDir = tree[0];
    expect(queriesDir.kind).toBe('folder');
    if (queriesDir.kind === 'folder') {
      expect(queriesDir.name).toBe('queries');
      // Folders sort before files
      expect(queriesDir.children[0].kind).toBe('folder');
      expect(queriesDir.children[0].name).toBe('sysadmin');
      expect(queriesDir.children[1].kind).toBe('file');
      expect(queriesDir.children[1].name).toBe('active.sql');
      expect(queriesDir.children[2].kind).toBe('file');
      expect(queriesDir.children[2].name).toBe('revenue.sql');
    }
  });

  it('openSqlFileFromDisk prompts to import external SQL files and supports saving external tabs', async () => {
    useWorkspaceStore.setState({ activeProjectId: 'proj_a', tabs: [], activeTabId: null });

    vi.mocked(api.inspectExternalSqlFile).mockResolvedValueOnce({
      absolutePath: '/outside/report.sql',
      fileName: 'report.sql',
      content: 'SELECT 7;',
      isInProject: false,
      existingFileId: null,
      relativePath: null,
    });

    // Open without importing -> opens external tab and saves directly to disk
    const openPromise = useWorkspaceStore.getState().openSqlFileFromDisk('/outside/report.sql');
    await Promise.resolve();
    const dlg = useDialogStore.getState().active;
    expect(dlg?.kind).toBe('choice');
    if (dlg?.kind === 'choice') {
      useDialogStore.getState().close();
      dlg.resolve('external');
    }
    await openPromise;

    const extTab = useWorkspaceStore.getState().tabs[0];
    expect(extTab.externalPath).toBe('/outside/report.sql');
    expect(extTab.fileId).toBeNull();

    useWorkspaceStore.getState().setActiveTabContent('SELECT 8;');
    vi.mocked(api.saveExternalSqlFile).mockResolvedValueOnce(undefined);
    await useWorkspaceStore.getState().saveActiveTab('save');
    expect(api.saveExternalSqlFile).toHaveBeenCalledWith('/outside/report.sql', 'SELECT 8;', 'proj_a');
    expect(useWorkspaceStore.getState().tabs[0].isDirty).toBe(false);

    // Import into project -> calls createSqlFile
    vi.mocked(api.inspectExternalSqlFile).mockResolvedValueOnce({
      absolutePath: '/outside/imported.sql',
      fileName: 'imported.sql',
      content: 'SELECT 42;',
      isInProject: false,
      existingFileId: null,
      relativePath: null,
    });
    const importedEntry = { id: 'f_imp', displayName: 'imported', relativePath: 'queries/imported.sql', tags: [], updatedAt: '' };
    vi.mocked(api.createSqlFile).mockResolvedValueOnce({ file: importedEntry, content: 'SELECT 42;' });
    vi.mocked(api.listProjects).mockResolvedValueOnce([{ ...projA, files: [...projA.files, importedEntry] }, projB]);
    vi.mocked(api.getSqlFile).mockResolvedValueOnce({ file: importedEntry, content: 'SELECT 42;' });

    const importPromise = useWorkspaceStore.getState().openSqlFileFromDisk('/outside/imported.sql');
    await Promise.resolve();
    const dlg2 = useDialogStore.getState().active;
    if (dlg2?.kind === 'choice') {
      useDialogStore.getState().close();
      dlg2.resolve('import');
    }
    await importPromise;
    expect(api.createSqlFile).toHaveBeenCalledWith('proj_a', expect.objectContaining({ displayName: 'imported', initialContent: 'SELECT 42;' }));
  });

  it('keeps external SQL tab attached to the origin project if active project changes mid-dialog', async () => {
    useWorkspaceStore.setState({
      activeProjectId: 'proj_a',
      tabs: [],
      activeTabId: null,
      tabsByProject: { proj_a: [], proj_b: [] },
      activeTabIdByProject: { proj_a: null, proj_b: null },
    });

    vi.mocked(api.inspectExternalSqlFile).mockResolvedValueOnce({
      absolutePath: '/outside/cross-project.sql',
      fileName: 'cross-project.sql',
      content: 'SELECT 123;',
      isInProject: false,
      existingFileId: null,
      relativePath: null,
    });

    const openPromise = useWorkspaceStore.getState().openSqlFileFromDisk('/outside/cross-project.sql');
    await Promise.resolve();

    // User switches to Project B while the import choice dialog is open
    await useWorkspaceStore.getState().selectProject('proj_b');
    expect(useWorkspaceStore.getState().activeProjectId).toBe('proj_b');

    const dlg = useDialogStore.getState().active;
    expect(dlg?.kind).toBe('choice');
    if (dlg?.kind === 'choice') {
      useDialogStore.getState().close();
      dlg.resolve('external');
    }
    await openPromise;

    // Must NOT appear in Project B's active tabs
    expect(useWorkspaceStore.getState().tabs.some((t) => t.externalPath === '/outside/cross-project.sql')).toBe(false);
    // Must be stored on Project A with Project A's connection (c1)
    const projATab = (useWorkspaceStore.getState().tabsByProject.proj_a ?? []).find(
      (t) => t.externalPath === '/outside/cross-project.sql'
    );
    expect(projATab).toBeDefined();
    expect(projATab?.connectionId).toBe('c1');
  });

  it('toggles layout sidebars, bottom panel, and opens Settings modal to requested tab', () => {
    expect(useWorkspaceStore.getState().showAiPanel).toBe(false);
    useWorkspaceStore.getState().setShowLeftSidebar(false);
    useWorkspaceStore.getState().setShowBottomPanel(false);
    useWorkspaceStore.getState().setShowAiPanel(true);
    expect(useWorkspaceStore.getState().showLeftSidebar).toBe(false);
    expect(useWorkspaceStore.getState().showBottomPanel).toBe(false);
    expect(useWorkspaceStore.getState().showAiPanel).toBe(true);

    useWorkspaceStore.getState().resetLayout();
    expect(useWorkspaceStore.getState().showLeftSidebar).toBe(true);
    expect(useWorkspaceStore.getState().showBottomPanel).toBe(true);
    expect(useWorkspaceStore.getState().showAiPanel).toBe(false);

    useWorkspaceStore.getState().openSettingsModal('ai');
    expect(useWorkspaceStore.getState().showSettingsModal).toBe(true);
    expect(useWorkspaceStore.getState().settingsTab).toBe('ai');
    useWorkspaceStore.getState().closeSettingsModal();
    expect(useWorkspaceStore.getState().showSettingsModal).toBe(false);
  });

  it('opens New Project modal on bootstrap when no projects exist or engine is unreachable', async () => {
    useWorkspaceStore.setState({ projects: [], activeProjectId: null, showProjectModal: false });
    vi.mocked(api.listProjects).mockResolvedValueOnce([]);
    await useWorkspaceStore.getState().bootstrap();

    expect(useWorkspaceStore.getState().bootstrapCompleted).toBe(true);
    expect(useWorkspaceStore.getState().engineError).toBeNull();
    expect(useWorkspaceStore.getState().activeProjectId).toBeNull();
    expect(useWorkspaceStore.getState().showProjectModal).toBe(true);

    // Engine failure with no loaded projects also surfaces error and opens New Project modal
    useWorkspaceStore.setState({ projects: [], activeProjectId: null, showProjectModal: false, engineError: null });
    vi.mocked(api.listProjects).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await useWorkspaceStore.getState().bootstrap();

    expect(useWorkspaceStore.getState().engineError).toBe('Failed to fetch');
    expect(useWorkspaceStore.getState().showProjectModal).toBe(true);
  });

  it('blocks opening connection and SSH modals when there is no active project and resets when last project is removed', async () => {
    useWorkspaceStore.setState({ projects: [], activeProjectId: null, showConnectionModal: false, showSshModal: false });

    useWorkspaceStore.getState().openConnectionModal(null);
    expect(useWorkspaceStore.getState().showConnectionModal).toBe(false);

    useWorkspaceStore.getState().setShowSshModal(true);
    expect(useWorkspaceStore.getState().showSshModal).toBe(false);

    // Once a project is active, modals open normally
    useWorkspaceStore.setState({ projects: [projA], activeProjectId: 'proj_a' });
    useWorkspaceStore.getState().openConnectionModal(null);
    expect(useWorkspaceStore.getState().showConnectionModal).toBe(true);
    useWorkspaceStore.getState().setShowSshModal(true);
    expect(useWorkspaceStore.getState().showSshModal).toBe(true);

    // Removing the last project closes connection/SSH modals and shows the New Project screen
    vi.mocked(api.listProjects).mockResolvedValueOnce([]);
    await useWorkspaceStore.getState().reloadProjects();
    expect(useWorkspaceStore.getState().activeProjectId).toBeNull();
    expect(useWorkspaceStore.getState().showConnectionModal).toBe(false);
    expect(useWorkspaceStore.getState().showSshModal).toBe(false);
    expect(useWorkspaceStore.getState().showProjectModal).toBe(true);
  });

  it('renames a project and reloads projects list', async () => {
    vi.mocked(api.updateProject).mockResolvedValueOnce({ ...projA, name: 'Renamed A' });
    vi.mocked(api.listProjects).mockResolvedValueOnce([{ ...projA, name: 'Renamed A' }, projB]);

    await useWorkspaceStore.getState().renameProject('proj_a', '  Renamed A  ');

    expect(api.updateProject).toHaveBeenCalledWith('proj_a', 'Renamed A');
    expect(useWorkspaceStore.getState().projects[0].name).toBe('Renamed A');
  });

  it('pages and sorts results on the server via executeQuery', async () => {
    const mkResponse = (page: number, pageSize: number, sortColumn: string | null, sortDirection: 'asc' | 'desc' | null) => ({
      queryId: `q_p${page}`,
      columns: [{ ordinal: 0, name: 'id', dataTypeName: 'INT', isKey: true, isUnique: true, isReadOnly: false, isAutoIncrement: true, allowDbNull: false }],
      rows: [[page]],
      rowsAffected: 0,
      durationMs: 5,
      truncated: true,
      editability: { editable: true, targetTable: 'payment', keyColumns: ['id'], editableColumns: [] },
      safeToRefresh: true,
      page,
      pageSize,
      hasMore: true,
      sortColumn,
      sortDirection,
      canPageAndSort: true,
    });

    useWorkspaceStore.setState({
      activeProjectId: 'proj_a',
      activeTabId: 't1',
      gridPageSize: 100,
      tabs: [
        {
          tabId: 't1',
          fileId: null,
          title: 'payment',
          content: 'SELECT * FROM payment;',
          savedContent: 'SELECT * FROM payment;',
          isDirty: false,
          connectionId: 'c1',
          database: 'budget',
          isExecuting: false,
          activeQueryId: 'q_p1',
          queryResult: mkResponse(1, 100, null, null),
          resultTarget: {
            projectId: 'proj_a',
            connectionId: 'c1',
            database: 'budget',
            sql: 'SELECT * FROM payment;',
            queryId: 'q_p1',
            safeToRefresh: true,
            page: 1,
            pageSize: 100,
            sortColumn: null,
            sortDirection: null,
            canPageAndSort: true,
          },
          resultStale: false,
          activeResultSetIndex: 0,
          stagedByResult: {},
        },
      ],
    });

    vi.mocked(api.executeQuery).mockResolvedValueOnce(mkResponse(2, 100, null, null));
    await useWorkspaceStore.getState().goToResultPage(2);
    expect(api.executeQuery).toHaveBeenLastCalledWith(
      'proj_a',
      'c1',
      'SELECT * FROM payment;',
      null,
      'budget',
      expect.any(String),
      { page: 2, pageSize: 100, sortColumn: null, sortDirection: null, sessionId: 't1' }
    );
    expect(useWorkspaceStore.getState().tabs[0].resultTarget?.page).toBe(2);

    vi.mocked(api.executeQuery).mockResolvedValueOnce(mkResponse(1, 100, 'amount', 'desc'));
    await useWorkspaceStore.getState().sortActiveResult('amount', 'desc');
    expect(api.executeQuery).toHaveBeenLastCalledWith(
      'proj_a',
      'c1',
      'SELECT * FROM payment;',
      null,
      'budget',
      expect.any(String),
      { page: 1, pageSize: 100, sortColumn: 'amount', sortDirection: 'desc', sessionId: 't1' }
    );
    expect(useWorkspaceStore.getState().tabs[0].resultTarget?.sortColumn).toBe('amount');
    expect(useWorkspaceStore.getState().tabs[0].resultTarget?.sortDirection).toBe('desc');

    // When backend reports canPageAndSort: false (e.g. SQL Server CTE with TOP), paging & sorting are blocked
    vi.mocked(api.executeQuery).mockClear();
    useWorkspaceStore.setState((s) => ({
      tabs: s.tabs.map((t) => ({
        ...t,
        resultTarget: t.resultTarget ? { ...t.resultTarget, canPageAndSort: false } : null,
      })),
    }));
    await useWorkspaceStore.getState().goToResultPage(2);
    await useWorkspaceStore.getState().sortActiveResult('id', 'asc');
    expect(api.executeQuery).not.toHaveBeenCalled();
  });

  it('filters visible databases (defaulting to all) and identifies system databases', () => {
    const allMySqlDbs = ['budget', 'information_schema', 'mysql', 'performance_schema', 'silver', 'sys'];
    const defaultConn = { id: 'm1', name: 'MySQL', kind: 'MySql' as const, database: 'budget' };
    expect(getVisibleDatabases(defaultConn, allMySqlDbs)).toEqual(allMySqlDbs);

    const filteredConn = { ...defaultConn, visibleDatabases: ['budget', 'information_schema'] };
    expect(getVisibleDatabases(filteredConn, allMySqlDbs)).toEqual(['budget', 'information_schema']);
    expect(getVisibleDatabases(filteredConn, allMySqlDbs, 'silver')).toEqual(['budget', 'information_schema', 'silver']);

    expect(isSystemDatabase('MySql', 'information_schema')).toBe(true);
    expect(isSystemDatabase('MySql', 'budget')).toBe(false);
    expect(isSystemDatabase('SqlServer', 'master')).toBe(true);
  });

  it('setShowSshModal tracks optional pre-selected profile id and clears it on close', () => {
    useWorkspaceStore.setState({ activeProjectId: 'proj_a', showSshModal: false, editingSshProfileId: null });
    useWorkspaceStore.getState().setShowSshModal(true, 'ssh_bastion');
    expect(useWorkspaceStore.getState().showSshModal).toBe(true);
    expect(useWorkspaceStore.getState().editingSshProfileId).toBe('ssh_bastion');

    useWorkspaceStore.getState().setShowSshModal(false);
    expect(useWorkspaceStore.getState().showSshModal).toBe(false);
    expect(useWorkspaceStore.getState().editingSshProfileId).toBeNull();
  });
});
