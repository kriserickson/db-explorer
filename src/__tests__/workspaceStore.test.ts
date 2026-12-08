import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectManifest } from '../api/types';

vi.mock('../api/client', () => ({
  api: {
    listProjects: vi.fn(),
    getSqlFile: vi.fn(),
    deleteSqlFile: vi.fn(),
    listDatabases: vi.fn().mockResolvedValue({ connectionId: 'c1', kind: 'Sqlite', databases: ['main'] }),
    getSchema: vi.fn().mockResolvedValue({ connectionId: 'c1', kind: 'Sqlite', databaseName: 'main', refreshedAt: '', objects: [] }),
    listQueryRuns: vi.fn().mockResolvedValue([]),
    createCheckpoint: vi.fn().mockResolvedValue({ id: 99 }),
  },
}));

import { api } from '../api/client';
import { filterOutboundTurns } from '../components/AiChatPanel';
import { stagedResultKey, useWorkspaceStore } from '../store/useWorkspaceStore';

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
    });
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
});
