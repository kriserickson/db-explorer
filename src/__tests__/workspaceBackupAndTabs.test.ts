import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectManifest, WorkspaceStateEnvelope } from '../api/types';

vi.mock('../api/client', async (importOriginal) => ({
  EngineError: (await importOriginal<typeof import('../api/client')>()).EngineError,
  api: {
    listProjects: vi.fn(),
    getAiSettings: vi.fn().mockResolvedValue(null),
    getWorkspaceState: vi.fn(),
    saveWorkspaceState: vi.fn(),
    recordAutosaveSnapshot: vi.fn(),
    revertDraftSnapshot: vi.fn(),
    getSqlFile: vi.fn(),
    createSqlFile: vi.fn(),
    saveSqlFile: vi.fn(),
    inspectExternalSqlFile: vi.fn(),
    saveExternalSqlFile: vi.fn(),
    executeQuery: vi.fn(),
    explainQuery: vi.fn(),
    sessionTransaction: vi.fn(),
    closeSession: vi.fn().mockResolvedValue({ closed: true }),
    listDatabases: vi.fn().mockResolvedValue({ connectionId: 'c1', kind: 'Sqlite', databases: ['main'] }),
    getSchema: vi.fn().mockResolvedValue({ connectionId: 'c1', kind: 'Sqlite', databaseName: 'main', refreshedAt: '', objects: [] }),
    listQueryRuns: vi.fn().mockResolvedValue([]),
    createCheckpoint: vi.fn().mockResolvedValue({ id: 50 }),
  },
}));

import { api, EngineError } from '../api/client';
import { resolveTabFullPath, resolveTabRelativePath } from '../utils/tabPaths';
import { useDialogStore } from '../store/useDialogStore';
import {
  PROJECTLESS_WORKSPACE_KEY,
  flushAllBackups,
  flushDrafts,
  flushWorkspaceState,
  getTabHistoryFileId,
  tabHistoryTarget,
  useWorkspaceStore,
} from '../store/useWorkspaceStore';
import { explainTabStatement, runTabQuery } from '../utils/runEditorQuery';

const projA: ProjectManifest = {
  id: 'proj_a',
  name: 'Project A',
  rootPath: 'C:\\Work\\ProjectA',
  files: [
    { id: 'f1', displayName: 'Active Customers', relativePath: 'queries/active.sql', tags: [], updatedAt: '' },
    { id: 'f2', displayName: 'Revenue', relativePath: 'queries/revenue.sql', tags: [], updatedAt: '' },
  ],
  connections: [
    { id: 'c1', name: 'Local SQLite', kind: 'Sqlite', filePath: 'C:\\Work\\ProjectA\\db.sqlite' },
    { id: 'c2', name: 'ReadOnly Prod', kind: 'Postgres', host: 'prod', database: 'app', readOnly: true },
  ],
  sshProfiles: [],
};

const projB: ProjectManifest = {
  id: 'proj_b',
  name: 'Project B',
  rootPath: '/workspace/proj-b',
  files: [{ id: 'fb1', displayName: 'Summary', relativePath: 'queries/summary.sql', tags: [], updatedAt: '' }],
  connections: [{ id: 'cb1', name: 'SQLite B', kind: 'Sqlite', filePath: '/workspace/proj-b/b.sqlite' }],
  sshProfiles: [],
};

describe('workspace backup, persistence, tab context actions & toolbar toggle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useDialogStore.setState({ active: null });
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(),
      projects: [projA, projB],
      activeProjectId: null,
      tabs: [],
      activeTabId: null,
      tabsByProject: {},
      activeTabIdByProject: {},
      preservedTabsByProject: {},
      workspaceHydrated: false,
      workspaceRevision: 0,
      bootstrapCompleted: false,
      engineError: null,
    });
  });

  it('hydrates saved layout, toolbar visibility, scratch tabs, dirty tracked edits, and preserves unavailable projects', async () => {
    const savedEnvelope: WorkspaceStateEnvelope = {
      revision: 4,
      updatedAt: '2026-12-18T10:00:00Z',
      state: {
        version: 1,
        activeProjectId: 'proj_a',
        layout: {
          showLeftSidebar: false,
          showBottomPanel: true,
          showAiPanel: true,
          showEditorToolbar: false,
          sidebarWidth: 310,
          aiWidth: 360,
          editorHeight: 420,
        },
        preferences: {
          editorFontSize: 15,
          sqlFilesViewMode: 'tree',
        },
        activeTabIdByProject: {
          proj_a: 'scratch_saved_1',
          proj_offline: 'tab_offline',
        },
        tabsByProject: {
          proj_a: [
            {
              tabId: 'tab_f1',
              fileId: 'f1',
              title: 'Active Customers',
              relativePath: 'queries/active.sql',
              isDirty: false,
              isPinned: true,
              connectionId: 'c1',
              database: null,
            },
            {
              tabId: 'tab_f2',
              fileId: 'f2',
              title: 'Revenue',
              relativePath: 'queries/revenue.sql',
              content: '-- unsaved draft\nSELECT 999;',
              savedContent: 'SELECT 2;',
              isDirty: true,
              isPinned: false,
              connectionId: 'c1',
              database: null,
            },
            {
              tabId: 'tab_deleted',
              fileId: 'f_deleted',
              title: 'Deleted Query',
              relativePath: 'queries/deleted.sql',
              content: 'SELECT 42;',
              savedContent: 'SELECT 0;',
              isDirty: true,
              isPinned: false,
              connectionId: 'c1',
              database: null,
            },
            {
              tabId: 'scratch_saved_1',
              fileId: null,
              title: 'Console 3',
              content: 'SELECT 123;',
              savedContent: 'SELECT 123;',
              isDirty: false,
              isPinned: false,
              connectionId: 'c1',
              database: null,
              historyQueryIds: ['q_old'],
            },
          ],
          proj_offline: [
            {
              tabId: 'tab_offline',
              fileId: null,
              title: 'Offline Draft',
              content: 'SELECT 777;',
              savedContent: '',
              isDirty: true,
              isPinned: false,
              connectionId: null,
              database: null,
            },
          ],
        },
      },
    };

    vi.mocked(api.listProjects).mockResolvedValue([projA, projB]);
    vi.mocked(api.getWorkspaceState).mockResolvedValue(savedEnvelope);
    vi.mocked(api.getSqlFile).mockImplementation(async (_pid, fid) => ({
      file: projA.files.find((f) => f.id === fid)!,
      content: fid === 'f1' ? 'SELECT 1 FROM disk;' : 'SELECT 2;',
      recoveredFromBackup: false,
    }));
    vi.mocked(api.saveWorkspaceState).mockResolvedValue({ revision: 5, updatedAt: '2026-12-18T10:01:00Z', state: null });

    // StrictMode double-bootstrap call shares a single flight
    await Promise.all([useWorkspaceStore.getState().bootstrap(), useWorkspaceStore.getState().bootstrap()]);
    expect(api.listProjects).toHaveBeenCalledTimes(1);

    const state = useWorkspaceStore.getState();
    expect(state.workspaceHydrated).toBe(true);
    expect(state.workspaceRevision).toBe(4);
    expect(state.showEditorToolbar).toBe(false);
    expect(state.showLeftSidebar).toBe(false);
    expect(state.sidebarWidth).toBe(310);
    expect(state.editorFontSize).toBe(15);
    expect(state.activeProjectId).toBe('proj_a');
    expect(state.activeTabId).toBe('scratch_saved_1');

    // Clean tracked file reloaded from disk; dirty tracked file kept draft; deleted dirty file recovered; scratch restored
    expect(state.tabs.map((t) => t.tabId)).toEqual(['tab_f1', 'tab_f2', 'tab_deleted', 'scratch_saved_1']);
    expect(state.tabs[0].content).toBe('SELECT 1 FROM disk;');
    expect(state.tabs[0].isPinned).toBe(true);
    expect(state.tabs[1].content).toBe('-- unsaved draft\nSELECT 999;');
    expect(state.tabs[1].isDirty).toBe(true);
    expect(state.tabs[2].fileId).toBeNull();
    expect(state.tabs[2].title).toBe('Recovered: Deleted Query');
    expect(state.tabs[2].content).toBe('SELECT 42;');
    expect(state.tabs[3].content).toBe('SELECT 123;');
    expect(state.tabs[3].historyQueryIds).toEqual(['q_old']);

    // Flushing workspace state preserves offline project AND omits clean file content
    await flushWorkspaceState();
    const [savedPayload, expectedRev] = vi.mocked(api.saveWorkspaceState).mock.calls[0];
    expect(expectedRev).toBe(4);
    expect(savedPayload.tabsByProject.proj_offline).toHaveLength(1);
    expect(savedPayload.tabsByProject.proj_a[0].content).toBeUndefined();
    expect(savedPayload.tabsByProject.proj_a[1].content).toBe('-- unsaved draft\nSELECT 999;');
    expect(savedPayload.tabsByProject.proj_a[3].content).toBe('SELECT 123;');
    expect(savedPayload.layout?.showEditorToolbar).toBe(false);
  });

  it('never overwrites backend workspace state when hydration fails and retries on 409 revision conflicts', async () => {
    vi.mocked(api.listProjects).mockRejectedValueOnce(new Error('Engine offline'));
    await useWorkspaceStore.getState().bootstrap();

    expect(useWorkspaceStore.getState().bootstrapCompleted).toBe(true);
    expect(useWorkspaceStore.getState().workspaceHydrated).toBe(false);

    await flushAllBackups();
    expect(api.saveWorkspaceState).not.toHaveBeenCalled();

    // Now hydrate successfully and simulate 409 conflict on save -> adopts server revision and retries once
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({ revision: 2, updatedAt: null, state: null });
    vi.mocked(api.getSqlFile).mockResolvedValue({ file: projA.files[0], content: 'SELECT 1;' });
    await useWorkspaceStore.getState().bootstrap();

    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 7))
      .mockResolvedValueOnce({ revision: 8, updatedAt: '2026-12-18T10:02:00Z', state: null });

    await flushWorkspaceState();
    expect(api.saveWorkspaceState).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.saveWorkspaceState).mock.calls[0][1]).toBe(2);
    expect(vi.mocked(api.saveWorkspaceState).mock.calls[1][1]).toBe(7);
    expect(useWorkspaceStore.getState().workspaceRevision).toBe(8);
  });

  it('pins tabs to the left and respects pinned tabs and scratch consoles during bulk close actions', async () => {
    useWorkspaceStore.setState({ activeProjectId: 'proj_a' });
    vi.mocked(api.getSqlFile).mockImplementation(async (_pid, fid) => ({
      file: projA.files.find((f) => f.id === fid)!,
      content: `SELECT '${fid}';`,
    }));

    await useWorkspaceStore.getState().openFile('proj_a', 'f1');
    await useWorkspaceStore.getState().openFile('proj_a', 'f2');
    useWorkspaceStore.getState().openScratchTab({ title: 'Scratch 1', content: 'SELECT 99;', connectionId: 'c1' });

    const [t1, t2, tScratch] = useWorkspaceStore.getState().tabs;

    // Pin t2 -> moves to the front of the tab bar
    useWorkspaceStore.getState().togglePinTab(t2.tabId);
    expect(useWorkspaceStore.getState().tabs.map((t) => t.tabId)).toEqual([t2.tabId, t1.tabId, tScratch.tabId]);
    expect(useWorkspaceStore.getState().tabs[0].isPinned).toBe(true);

    // Close Saved -> closes ONLY clean disk-backed unpinned t1; keeps pinned t2 AND keeps unsaved Scratch 1!
    await useWorkspaceStore.getState().closeSavedTabs();
    expect(useWorkspaceStore.getState().tabs.map((t) => t.tabId)).toEqual([t2.tabId, tScratch.tabId]);

    // Re-open f1 (clean) and add a dirty edit to Scratch 1; Close All skips pinned t2 and prompts for Scratch 1
    await useWorkspaceStore.getState().openFile('proj_a', 'f1');
    const closeAll = useWorkspaceStore.getState().closeAllTabs();
    const dlg = useDialogStore.getState().active;
    expect(dlg?.kind).toBe('confirm');
    if (dlg?.kind === 'confirm') {
      useDialogStore.getState().close();
      dlg.resolve(true);
    }
    await closeAll;
    expect(useWorkspaceStore.getState().tabs.map((t) => t.tabId)).toEqual([t2.tabId]);

    // Unpin t2 and explicit Close removes it
    useWorkspaceStore.getState().togglePinTab(t2.tabId);
    expect(useWorkspaceStore.getState().tabs[0].isPinned).toBe(false);
    await useWorkspaceStore.getState().closeTab(t2.tabId);
    expect(useWorkspaceStore.getState().tabs).toHaveLength(0);
  });

  it('executes, formats, saves, and switches connections on a background tab without reading the active tab', async () => {
    useWorkspaceStore.setState({ activeProjectId: 'proj_a' });
    useWorkspaceStore.getState().openScratchTab({ title: 'Active Tab', content: 'SELECT 1;', connectionId: 'c1' });
    useWorkspaceStore.getState().openScratchTab({ title: 'Background Tab', content: 'select 2 from dual;', connectionId: 'c1' });
    const [tabA, tabB] = useWorkspaceStore.getState().tabs;
    useWorkspaceStore.getState().setActiveTab(tabA.tabId);

    // Format background tabB directly
    useWorkspaceStore.getState().formatTabSql(tabB.tabId);
    expect(useWorkspaceStore.getState().tabs[0].content).toBe('SELECT 1;');
    expect(useWorkspaceStore.getState().tabs[1].content).toContain('SELECT');

    // Switch connection on background tabB directly
    useWorkspaceStore.getState().setTabConnection(tabB.tabId, 'c2');
    expect(useWorkspaceStore.getState().tabs[0].connectionId).toBe('c1');
    expect(useWorkspaceStore.getState().tabs[1].connectionId).toBe('c2');

    // Run background tabB via runTabQuery while a mounted editor belongs to tabA -> runs tabB SQL, NOT tabA!
    const fakeActiveEditor = {
      getModel: () => ({ getValue: () => 'SELECT 1;' }),
      getPosition: () => ({ lineNumber: 1, column: 1 }),
      getSelection: () => null,
      focus: vi.fn(),
    } as unknown as Parameters<typeof runTabQuery>[1] extends { editor: infer E } | null | undefined ? E : never;

    vi.mocked(api.executeQuery).mockResolvedValueOnce({
      queryId: 'q_bg',
      columns: [],
      rows: [],
      rowsAffected: 0,
      durationMs: 1,
      truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
    });

    await runTabQuery(tabB.tabId, { tabId: tabA.tabId, editor: fakeActiveEditor });
    expect(useWorkspaceStore.getState().activeTabId).toBe(tabB.tabId);
    expect(vi.mocked(api.executeQuery).mock.calls[0][2]).toContain('2');
    expect(vi.mocked(api.executeQuery).mock.calls[0][1]).toBe('c2');

    // Explain background tabA while tabB is active
    vi.mocked(api.explainQuery).mockResolvedValueOnce({ roots: [], raw: 'SCAN' });
    await explainTabStatement(tabA.tabId, { tabId: tabB.tabId, editor: fakeActiveEditor });
    expect(useWorkspaceStore.getState().activeTabId).toBe(tabA.tabId);
    expect(vi.mocked(api.explainQuery).mock.calls[0][3]).toBe('SELECT 1;');
  });

  it('migrates scratch history on Save As, reveals file in Explorer View, and resolves tab paths safely', async () => {
    useWorkspaceStore.setState({ activeProjectId: 'proj_a', showLeftSidebar: false });
    useWorkspaceStore.getState().openScratchTab({ title: 'Temp Query', content: 'SELECT 7;', connectionId: 'c1' });
    const scratch = useWorkspaceStore.getState().tabs[0];

    expect(resolveTabFullPath(projA.rootPath, scratch)).toBeNull();
    expect(resolveTabRelativePath(scratch)).toBeNull();
    expect(getTabHistoryFileId(scratch)).toBe(scratch.tabId);
    expect(tabHistoryTarget('proj_a', scratch)).toEqual({
      projectId: 'proj_a',
      fileId: scratch.tabId,
      tabId: scratch.tabId,
      title: 'Temp Query',
      isTrackedFile: false,
    });

    // External tab without hashed externalHistoryKey never leaks raw path as history ID
    const externalNoKey = { ...scratch, tabId: 'ext_/secret/a.sql', externalPath: '/secret/a.sql', externalHistoryKey: null };
    expect(getTabHistoryFileId(externalNoKey)).toBeNull();
    expect(tabHistoryTarget('proj_a', externalNoKey)).toBeNull();
    expect(resolveTabFullPath(projA.rootPath, externalNoKey)).toBe('/secret/a.sql');
    expect(resolveTabRelativePath(externalNoKey)).toBeNull();

    // Save scratch console to project passes sourceHistoryFileId
    vi.mocked(api.createSqlFile).mockResolvedValueOnce({
      file: { id: 'f_new', displayName: 'Saved Temp', relativePath: 'queries/saved-temp.sql', tags: [], updatedAt: '' },
      content: 'SELECT 7;',
    });
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA]);

    const savePromise = useWorkspaceStore.getState().saveTab(scratch.tabId);
    const dlg = useDialogStore.getState().active;
    expect(dlg?.kind).toBe('prompt');
    if (dlg?.kind === 'prompt') {
      useDialogStore.getState().close();
      dlg.resolve({ name: 'Saved Temp', folder: '', tags: '' });
    }
    await savePromise;

    expect(api.createSqlFile).toHaveBeenCalledWith(
      'proj_a',
      expect.objectContaining({ sourceHistoryFileId: scratch.tabId, displayName: 'Saved Temp', initialContent: 'SELECT 7;' })
    );

    const savedTab = useWorkspaceStore.getState().tabs[0];
    expect(resolveTabFullPath(projA.rootPath, savedTab)).toBe('C:\\Work\\ProjectA\\queries\\saved-temp.sql');
    expect(resolveTabRelativePath(savedTab)).toBe('queries/saved-temp.sql');

    // Reveal in Explorer View opens left sidebar and triggers reveal request
    useWorkspaceStore.getState().revealFileInExplorer('f_new');
    expect(useWorkspaceStore.getState().showLeftSidebar).toBe(true);
    expect(useWorkspaceStore.getState().revealedFileRequest?.fileId).toBe('f_new');

    // Toggle editor toolbar persists and resets with resetLayout
    useWorkspaceStore.getState().setShowEditorToolbar(false);
    expect(useWorkspaceStore.getState().showEditorToolbar).toBe(false);
    useWorkspaceStore.getState().resetLayout();
    expect(useWorkspaceStore.getState().showEditorToolbar).toBe(true);
  });

  it('persists, autosaves, preserves across project open, and restores projectless scratch consoles', async () => {
    vi.mocked(api.listProjects).mockResolvedValue([]);
    vi.mocked(api.getWorkspaceState).mockResolvedValue({ revision: 0, updatedAt: null, state: null });
    vi.mocked(api.saveWorkspaceState).mockResolvedValue({ revision: 1, updatedAt: '2026-12-18T10:00:00Z', state: null });
    vi.mocked(api.recordAutosaveSnapshot).mockResolvedValue({ recorded: true, item: null });

    await useWorkspaceStore.getState().bootstrap();
    expect(useWorkspaceStore.getState().activeProjectId).toBeNull();

    // Open and edit a scratch console with no project registered
    useWorkspaceStore.getState().openScratchTab({ title: 'Orphan Console', content: 'SELECT 1;' });
    const orphanTab = useWorkspaceStore.getState().tabs[0];
    useWorkspaceStore.getState().setActiveTabContent('SELECT 42 FROM orphan;');

    await flushDrafts();
    expect(api.recordAutosaveSnapshot).toHaveBeenCalledWith(
      PROJECTLESS_WORKSPACE_KEY,
      orphanTab.tabId,
      'SELECT 42 FROM orphan;'
    );

    await flushWorkspaceState();
    const [savedPayload] = vi.mocked(api.saveWorkspaceState).mock.calls[0];
    expect(savedPayload.tabsByProject[PROJECTLESS_WORKSPACE_KEY]).toHaveLength(1);
    expect(savedPayload.tabsByProject[PROJECTLESS_WORKSPACE_KEY][0].content).toBe('SELECT 42 FROM orphan;');

    // Opening a project preserves the projectless scratch console under PROJECTLESS_WORKSPACE_KEY
    useWorkspaceStore.setState({ projects: [projA] });
    vi.mocked(api.getSqlFile).mockResolvedValue({ file: projA.files[0], content: 'SELECT 1;' });
    await useWorkspaceStore.getState().selectProject('proj_a');
    expect(useWorkspaceStore.getState().tabsByProject[PROJECTLESS_WORKSPACE_KEY]?.[0].content).toBe(
      'SELECT 42 FROM orphan;'
    );

    // Unregistering the last project restores the scratch tab, editing + closing it keeps latest autosave and does not resurrect it
    vi.mocked(api.listProjects).mockResolvedValueOnce([]);
    await useWorkspaceStore.getState().reloadProjects();
    expect(useWorkspaceStore.getState().activeProjectId).toBeNull();
    expect(useWorkspaceStore.getState().tabs).toHaveLength(1);
    expect(useWorkspaceStore.getState().tabsByProject[PROJECTLESS_WORKSPACE_KEY]).toBeUndefined();

    useWorkspaceStore.getState().setActiveTabContent('SELECT 99 FROM orphan_v2;');
    vi.mocked(api.recordAutosaveSnapshot).mockClear();
    const closing = useWorkspaceStore.getState().closeTab(orphanTab.tabId);
    const confirmDlg = useDialogStore.getState().active;
    if (confirmDlg?.kind === 'confirm') {
      useDialogStore.getState().close();
      confirmDlg.resolve(true);
    }
    await closing;
    await flushDrafts();
    expect(useWorkspaceStore.getState().tabs).toHaveLength(0);
    expect(api.recordAutosaveSnapshot).toHaveBeenCalledTimes(1);
    expect(api.recordAutosaveSnapshot).toHaveBeenLastCalledWith(
      PROJECTLESS_WORKSPACE_KEY,
      orphanTab.tabId,
      'SELECT 99 FROM orphan_v2;'
    );

    // Opening a project after closing the scratch tab does NOT resurrect it (keeps explicit empty list)
    useWorkspaceStore.setState({ projects: [projA] });
    await useWorkspaceStore.getState().selectProject('proj_a');
    expect(useWorkspaceStore.getState().tabsByProject[PROJECTLESS_WORKSPACE_KEY]).toEqual([]);

    // A 409 conflict after closing the scratch tab must NOT resurrect the closed scratch tab
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 9, savedPayload))
      .mockResolvedValueOnce({ revision: 10, updatedAt: '2026-12-18T10:02:00Z', state: null });
    await flushWorkspaceState();
    const afterCloseCalls = vi.mocked(api.saveWorkspaceState).mock.calls;
    expect(afterCloseCalls[afterCloseCalls.length - 1][0].tabsByProject[PROJECTLESS_WORKSPACE_KEY]).toEqual([]);

    // Opening a new tab via PROJECTLESS_WORKSPACE_KEY while activeProjectId is null opens in visible tabs
    vi.mocked(api.listProjects).mockResolvedValueOnce([]);
    await useWorkspaceStore.getState().reloadProjects();
    useWorkspaceStore.getState().openScratchTab({
      projectId: PROJECTLESS_WORKSPACE_KEY,
      title: 'Restored Snapshot',
      content: 'SELECT 555;',
    });
    expect(useWorkspaceStore.getState().tabs.map((t) => t.title)).toEqual(['Restored Snapshot']);

    // Restarting with registered projects MUST preserve saved projectless scratch drafts on first save
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(),
      projects: [],
      activeProjectId: null,
      tabs: [],
      activeTabId: null,
      tabsByProject: {},
      activeTabIdByProject: {},
      preservedTabsByProject: {},
      workspaceHydrated: false,
    });
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({
      revision: 1,
      updatedAt: '2026-12-18T10:00:00Z',
      state: savedPayload,
    });
    vi.mocked(api.saveWorkspaceState).mockResolvedValueOnce({ revision: 2, updatedAt: '2026-12-18T10:03:00Z', state: null });
    await useWorkspaceStore.getState().bootstrap();
    await flushWorkspaceState();
    const restartCalls = vi.mocked(api.saveWorkspaceState).mock.calls;
    expect(restartCalls[restartCalls.length - 1][0].tabsByProject[PROJECTLESS_WORKSPACE_KEY]?.[0].content).toBe(
      'SELECT 42 FROM orphan;'
    );

    // Restarting with zero projects restores the saved projectless scratch console
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(),
      projects: [],
      activeProjectId: null,
      tabs: [],
      activeTabId: null,
      tabsByProject: {},
      activeTabIdByProject: {},
      preservedTabsByProject: {},
      workspaceHydrated: false,
    });
    vi.mocked(api.listProjects).mockResolvedValueOnce([]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({
      revision: 1,
      updatedAt: '2026-12-18T10:00:00Z',
      state: savedPayload,
    });
    await useWorkspaceStore.getState().bootstrap();
    expect(useWorkspaceStore.getState().activeProjectId).toBeNull();
    expect(useWorkspaceStore.getState().tabs).toHaveLength(1);
    expect(useWorkspaceStore.getState().tabs[0].content).toBe('SELECT 42 FROM orphan;');
  });

  it('reconciles normalized remote drafts on 409 without losing live transactions on unchanged inactive tabs', async () => {
    // Hydrate with raw backend-shaped persisted JSON (different key order / omitted optional fields) for both proj_a and proj_b
    const initialRemoteState = {
      version: 1,
      activeProjectId: 'proj_a',
      activeTabIdByProject: { proj_a: 'tab_f1', proj_b: 'scratch_b1' },
      tabsByProject: {
        proj_a: [
          {
            isDirty: false,
            title: 'Active Customers',
            tabId: 'tab_f1',
            fileId: 'f1',
            relativePath: 'queries/active.sql',
            connectionId: 'c1',
            database: null,
          },
        ],
        proj_b: [
          {
            content: 'SELECT 1 FROM b;',
            title: 'B Console',
            tabId: 'scratch_b1',
            fileId: null,
            isDirty: false,
            connectionId: 'cb1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA, projB]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({
      revision: 1,
      updatedAt: '2026-12-18T10:00:00Z',
      state: initialRemoteState,
    });
    vi.mocked(api.getSqlFile).mockImplementation(async (pid, fid) => ({
      file: (pid === 'proj_a' ? projA : projB).files.find((f) => f.id === fid)!,
      content: 'SELECT 1;',
    }));
    await useWorkspaceStore.getState().bootstrap();

    // Open an active transaction on proj_a's tab_f1
    const origSessionId = useWorkspaceStore.getState().tabs[0].sessionId!;
    useWorkspaceStore.setState((s) => ({
      tabs: s.tabs.map((t) => ({
        ...t,
        sessionStatus: {
          sessionId: origSessionId,
          projectId: 'proj_a',
          connectionId: 'c1',
          kind: 'Sqlite',
          database: 'main',
          isOpen: true,
          inTransaction: true,
          transactionAborted: false,
          autoCommit: false,
          transactionDepth: 1,
        },
      })),
    }));

    // Visit initially inactive proj_b (restoring its raw persisted tab into live EditorTab), then switch back to proj_a and then to proj_b
    await useWorkspaceStore.getState().selectProject('proj_b');
    await useWorkspaceStore.getState().selectProject('proj_a');
    // Now proj_b is cached in tabsByProject unchanged since hydration; switch to proj_b so proj_a (with live TX) is inactive
    // First test: while proj_a is active, 409 arrives with a NEWER remote draft for proj_b -> must NOT overwrite newer remote proj_b!
    const newerRemoteForB = {
      version: 1,
      activeProjectId: 'proj_b',
      tabsByProject: {
        proj_a: initialRemoteState.tabsByProject.proj_a,
        proj_b: [
          {
            tabId: 'scratch_b2',
            fileId: null,
            title: 'Newer Remote B',
            content: 'SELECT 999 FROM b;',
            savedContent: '',
            isDirty: true,
            isPinned: false,
            connectionId: 'cb1',
            database: null,
          },
        ],
      },
      activeTabIdByProject: { proj_a: 'tab_f1', proj_b: 'scratch_b2' },
    };

    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 2, newerRemoteForB))
      .mockResolvedValueOnce({ revision: 3, updatedAt: '2026-12-18T10:05:00Z', state: null });

    await flushWorkspaceState();
    let calls = vi.mocked(api.saveWorkspaceState).mock.calls;
    const [retryPayload1, retryRev1] = calls[calls.length - 1];
    expect(retryRev1).toBe(2);
    expect(retryPayload1.tabsByProject.proj_b?.[0].content).toBe('SELECT 999 FROM b;');
    expect(retryPayload1.activeTabIdByProject.proj_b).toBe('scratch_b2');

    // Second test: switch to proj_b so proj_a (with open TX) is inactive; 409 arrives with an ADDITIONAL remote tab in proj_a
    // -> must reconcile the additional remote tab AND retain proj_a's live session/transaction on tab_f1!
    await useWorkspaceStore.getState().selectProject('proj_b');
    const remoteWithExtraTabInA = {
      ...newerRemoteForB,
      tabsByProject: {
        ...newerRemoteForB.tabsByProject,
        proj_a: [
          ...newerRemoteForB.tabsByProject.proj_a,
          {
            tabId: 'remote_extra_in_a',
            fileId: null,
            title: 'Extra Remote Tab',
            content: 'SELECT 42;',
            savedContent: 'SELECT 42;',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 4, remoteWithExtraTabInA))
      .mockResolvedValueOnce({ revision: 5, updatedAt: '2026-12-18T10:06:00Z', state: null });

    await flushWorkspaceState();
    // Simulate a failed restore first -> retained session must survive until restore succeeds!
    vi.mocked(api.getSqlFile).mockRejectedValueOnce(new Error('transient io'));
    await useWorkspaceStore.getState().selectProject('proj_a');
    expect(useWorkspaceStore.getState().activeProjectId).toBe('proj_b');

    // Now restore succeeds -> SQLite session (database: 'main' vs tab database: null) is preserved!
    await useWorkspaceStore.getState().selectProject('proj_a');
    expect(useWorkspaceStore.getState().tabs.map((t) => t.tabId)).toEqual(['tab_f1', 'remote_extra_in_a']);
    expect(useWorkspaceStore.getState().tabs[0].sessionId).toBe(origSessionId);
    expect(useWorkspaceStore.getState().tabs[0].sessionStatus?.inTransaction).toBe(true);
  });

  it('preserves projectless drafts when flushing during unregister and ignores disk-matched isDirty reset on 409 conflict', async () => {
    // 1. Unregistering active proj_a while proj_b remains must keep projectless drafts even if a flush occurs before selectProject
    useWorkspaceStore.setState({
      workspaceHydrated: true,
      workspaceRevision: 1,
      projects: [projA, projB],
      activeProjectId: 'proj_a',
      tabs: [],
      tabsByProject: {
        [PROJECTLESS_WORKSPACE_KEY]: [
          {
            tabId: 'scratch_keep',
            fileId: null,
            title: 'Keep Me',
            content: 'SELECT 777;',
            savedContent: 'SELECT 777;',
            isDirty: false,
            connectionId: null,
            database: null,
            isExecuting: false,
            activeQueryId: null,
            queryResult: null,
            resultTarget: null,
            resultStale: false,
            activeResultSetIndex: 0,
            stagedByResult: {},
          },
        ],
      },
    });
    vi.mocked(api.saveWorkspaceState).mockResolvedValueOnce({ revision: 2, updatedAt: '2026-12-18T10:08:00Z', state: null });
    vi.mocked(api.getSqlFile).mockResolvedValue({ file: projB.files[0], content: 'SELECT 1;' });
    useWorkspaceStore.getState().removeProjectState('proj_a');
    await flushWorkspaceState();
    const midUnregisterCalls = vi.mocked(api.saveWorkspaceState).mock.calls;
    expect(midUnregisterCalls[midUnregisterCalls.length - 1][0].tabsByProject[PROJECTLESS_WORKSPACE_KEY]?.[0].content).toBe(
      'SELECT 777;'
    );
    await useWorkspaceStore.getState().selectProject('proj_b');
    expect(useWorkspaceStore.getState().tabsByProject[PROJECTLESS_WORKSPACE_KEY]?.[0].content).toBe('SELECT 777;');

    // 2. Restoring an initially inactive dirty tracked file whose disk content now matches the draft (clearing isDirty)
    // must NOT count as a local edit on 409
    useWorkspaceStore.setState({
      ...useWorkspaceStore.getInitialState(),
      projects: [],
      activeProjectId: null,
      tabs: [],
      activeTabId: null,
      tabsByProject: {},
      activeTabIdByProject: {},
      preservedTabsByProject: {},
      workspaceHydrated: false,
    });
    const initialState = {
      version: 1,
      activeProjectId: 'proj_a',
      activeTabIdByProject: { proj_a: 'tab_f1', proj_b: 'tab_fb1' },
      tabsByProject: {
        proj_a: [
          {
            tabId: 'tab_f1',
            fileId: 'f1',
            title: 'Active Customers',
            relativePath: 'queries/active.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
        proj_b: [
          {
            tabId: 'tab_fb1',
            fileId: 'fb1',
            title: 'Summary',
            relativePath: 'queries/summary.sql',
            content: 'SELECT draft_v1;',
            savedContent: 'SELECT disk_v1;',
            isDirty: true,
            isPinned: false,
            connectionId: 'cb1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA, projB]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({ revision: 1, updatedAt: null, state: initialState });
    vi.mocked(api.getSqlFile).mockImplementation(async (pid, fid) => ({
      file: (pid === 'proj_a' ? projA : projB).files.find((f) => f.id === fid)!,
      // Disk now matches the draft ('SELECT draft_v1;'), so restoreTabs clears isDirty to false!
      content: fid === 'fb1' ? 'SELECT draft_v1;' : 'SELECT 1;',
    }));
    await useWorkspaceStore.getState().bootstrap();

    // Visit proj_b (disk sync clears isDirty, user makes NO edit), then switch back to proj_a
    await useWorkspaceStore.getState().selectProject('proj_b');
    expect(useWorkspaceStore.getState().tabs[0].isDirty).toBe(false);
    await useWorkspaceStore.getState().selectProject('proj_a');

    // 409 conflict arrives with a newer remote draft for proj_b -> retry MUST keep newer remote draft!
    const newerRemote = {
      ...initialState,
      tabsByProject: {
        ...initialState.tabsByProject,
        proj_b: [
          {
            ...initialState.tabsByProject.proj_b[0],
            content: 'SELECT draft_v2_remote;',
          },
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 2, newerRemote))
      .mockResolvedValueOnce({ revision: 3, updatedAt: '2026-12-18T10:10:00Z', state: null });
    await flushWorkspaceState();
    const calls = vi.mocked(api.saveWorkspaceState).mock.calls;
    expect(calls[calls.length - 1][0].tabsByProject.proj_b?.[0].content).toBe('SELECT draft_v2_remote;');
  });

  it('handles cancelled restore, incompatible-connection 409, in-flight save baseline race, and mid-restore 409 safely', async () => {
    const initialState = {
      version: 1,
      activeProjectId: 'proj_a',
      activeTabIdByProject: { proj_a: 'tab_f1', proj_b: 'tab_fb1' },
      tabsByProject: {
        proj_a: [
          {
            tabId: 'tab_f1',
            fileId: 'f1',
            title: 'Active Customers',
            relativePath: 'queries/active.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
        proj_b: [
          {
            tabId: 'tab_fb1',
            fileId: 'fb1',
            title: 'Summary',
            relativePath: 'queries/summary.sql',
            content: 'SELECT draft_v1;',
            savedContent: 'SELECT disk_v1;',
            isDirty: true,
            isPinned: false,
            connectionId: 'cb1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA, projB]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({ revision: 1, updatedAt: null, state: initialState });
    vi.mocked(api.getSqlFile).mockImplementation(async (pid, fid) => ({
      file: (pid === 'proj_a' ? projA : projB).files.find((f) => f.id === fid)!,
      content: fid === 'fb1' ? 'SELECT draft_v1;' : 'SELECT 1;',
    }));
    await useWorkspaceStore.getState().bootstrap();

    // Put proj_a tab_f1 in an uncommitted SQLite transaction on c1
    const origSessionId = useWorkspaceStore.getState().tabs[0].sessionId!;
    useWorkspaceStore.setState((s) => ({
      tabs: s.tabs.map((t) => ({
        ...t,
        sessionStatus: {
          sessionId: origSessionId,
          projectId: 'proj_a',
          connectionId: 'c1',
          kind: 'Sqlite',
          database: 'main',
          isOpen: true,
          inTransaction: true,
          transactionAborted: false,
          autoCommit: false,
          transactionDepth: 1,
        },
      })),
    }));

    // Start an in-flight save BEFORE visiting proj_b (simulating older save finishing after restore)
    let resolveInFlightSave!: (v: WorkspaceStateEnvelope) => void;
    vi.mocked(api.saveWorkspaceState).mockImplementationOnce(
      () => new Promise<WorkspaceStateEnvelope>((resolve) => { resolveInFlightSave = resolve; })
    );
    const inFlightFlush = flushWorkspaceState();

    // Visit proj_b while that older save is in flight (restore normalizes isDirty -> false and records newer baseline!)
    await useWorkspaceStore.getState().selectProject('proj_b');
    resolveInFlightSave({ revision: 2, updatedAt: '2026-12-18T10:01:00Z', state: null });
    await inFlightFlush;

    // 1. Trigger a 409 for proj_a where remote changes tab_f1's connection to c2 (incompatible!) AND adds a tab
    const incompatibleRemoteA = {
      ...initialState,
      tabsByProject: {
        ...initialState.tabsByProject,
        proj_a: [
          { ...initialState.tabsByProject.proj_a[0], connectionId: 'c2' },
          {
            tabId: 'remote_a2',
            fileId: null,
            title: 'Remote A2',
            content: 'SELECT 2;',
            savedContent: 'SELECT 2;',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 3, incompatibleRemoteA))
      .mockResolvedValueOnce({ revision: 4, updatedAt: '2026-12-18T10:02:00Z', state: null });
    await flushWorkspaceState();

    // 2. Start restoring proj_a, then CANCEL mid-restore by switching back to proj_b -> retained session must NOT be consumed!
    let resolveSlowGetSql!: (v: { file: typeof projA.files[0]; content: string }) => void;
    vi.mocked(api.getSqlFile).mockImplementationOnce(
      () => new Promise((resolve) => { resolveSlowGetSql = resolve; })
    );
    const cancelledRestore = useWorkspaceStore.getState().selectProject('proj_a');
    await useWorkspaceStore.getState().selectProject('proj_b');
    resolveSlowGetSql({ file: projA.files[0], content: 'SELECT 1;' });
    await cancelledRestore;
    expect(useWorkspaceStore.getState().activeProjectId).toBe('proj_b');

    // 3. Start restoring proj_a again, and while awaiting getSqlFile, trigger a 409 with NEWER remote content for proj_a!
    let resolveSecondGetSql!: (v: { file: typeof projA.files[0]; content: string }) => void;
    vi.mocked(api.getSqlFile).mockImplementationOnce(
      () => new Promise((resolve) => { resolveSecondGetSql = resolve; })
    );
    const restoreWithMid409 = useWorkspaceStore.getState().selectProject('proj_a');

    const newerRemoteA = {
      ...incompatibleRemoteA,
      tabsByProject: {
        ...incompatibleRemoteA.tabsByProject,
        proj_a: [
          { ...initialState.tabsByProject.proj_a[0], connectionId: 'c2' },
          {
            tabId: 'remote_a3',
            fileId: null,
            title: 'Newer Mid-Restore Tab',
            content: 'SELECT 333;',
            savedContent: 'SELECT 333;',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 5, newerRemoteA))
      .mockResolvedValueOnce({ revision: 6, updatedAt: '2026-12-18T10:03:00Z', state: null });
    await flushWorkspaceState();

    resolveSecondGetSql({ file: projA.files[0], content: 'SELECT 1;' });
    await restoreWithMid409;

    // Must have reloaded the NEWER mid-restore snapshot (remote_a3, NOT stale remote_a2) AND preserved c1 + origSessionId + TX!
    expect(useWorkspaceStore.getState().activeProjectId).toBe('proj_a');
    expect(useWorkspaceStore.getState().tabs.map((t) => t.tabId)).toEqual(['tab_f1', 'remote_a3']);
    expect(useWorkspaceStore.getState().tabs[0].connectionId).toBe('c1');
    expect(useWorkspaceStore.getState().tabs[0].sessionId).toBe(origSessionId);
    expect(useWorkspaceStore.getState().tabs[0].sessionStatus?.inTransaction).toBe(true);
  });

  it('isolated save-ordering: older in-flight save does not overwrite post-restore baseline before an immediate 409', async () => {
    const initialState = {
      version: 1,
      activeProjectId: 'proj_a',
      activeTabIdByProject: { proj_a: 'tab_f1', proj_b: 'tab_fb1' },
      tabsByProject: {
        proj_a: [
          {
            tabId: 'tab_f1',
            fileId: 'f1',
            title: 'Active Customers',
            relativePath: 'queries/active.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
        proj_b: [
          {
            tabId: 'tab_fb1',
            fileId: 'fb1',
            title: 'Summary',
            relativePath: 'queries/summary.sql',
            content: 'SELECT draft_v1;',
            savedContent: 'SELECT disk_v1;',
            isDirty: true,
            isPinned: false,
            connectionId: 'cb1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA, projB]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({ revision: 1, updatedAt: null, state: initialState });
    vi.mocked(api.getSqlFile).mockImplementation(async (pid, fid) => ({
      file: (pid === 'proj_a' ? projA : projB).files.find((f) => f.id === fid)!,
      // Disk matches saved draft_v1 so restoring proj_b clears isDirty -> false!
      content: fid === 'fb1' ? 'SELECT draft_v1;' : 'SELECT 1;',
    }));
    await useWorkspaceStore.getState().bootstrap();

    // Start an older save BEFORE visiting proj_b
    let resolveOlderSave!: (v: WorkspaceStateEnvelope) => void;
    vi.mocked(api.saveWorkspaceState).mockImplementationOnce(
      () => new Promise<WorkspaceStateEnvelope>((resolve) => { resolveOlderSave = resolve; })
    );
    const olderSave = flushWorkspaceState();

    // Visit proj_b (normalizes isDirty -> false and records newer baseline seq) then switch back to proj_a
    await useWorkspaceStore.getState().selectProject('proj_b');
    expect(useWorkspaceStore.getState().tabs[0].isDirty).toBe(false);
    await useWorkspaceStore.getState().selectProject('proj_a');

    // Now the older save settles — it must NOT clobber proj_b's post-restore baseline!
    resolveOlderSave({ revision: 2, updatedAt: '2026-12-18T10:01:00Z', state: null });
    await olderSave;

    // Immediately trigger a 409 (with NO intervening successful save!) carrying a newer remote draft for proj_b
    const newerRemoteB = {
      ...initialState,
      tabsByProject: {
        ...initialState.tabsByProject,
        proj_b: [{ ...initialState.tabsByProject.proj_b[0], content: 'SELECT remote_b_newer;' }],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 3, newerRemoteB))
      .mockResolvedValueOnce({ revision: 4, updatedAt: '2026-12-18T10:02:00Z', state: null });
    await flushWorkspaceState();

    const calls = vi.mocked(api.saveWorkspaceState).mock.calls;
    expect(calls[calls.length - 1][0].tabsByProject.proj_b?.[0].content).toBe('SELECT remote_b_newer;');
  });

  it('preserves a retained active transaction in a recovery tab when a remote Save As targets an unknown fileId', async () => {
    const initialState = {
      version: 1,
      activeProjectId: 'proj_a',
      activeTabIdByProject: { proj_a: 'scratch_tx', proj_b: 'tab_fb1' },
      tabsByProject: {
        proj_a: [
          {
            tabId: 'scratch_tx',
            fileId: null,
            title: 'Console 1',
            content: 'BEGIN; UPDATE orders SET status = 1;',
            savedContent: '',
            isDirty: true,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
        proj_b: [
          {
            tabId: 'tab_fb1',
            fileId: 'fb1',
            title: 'Summary',
            relativePath: 'queries/summary.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'cb1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA, projB]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({ revision: 1, updatedAt: null, state: initialState });
    vi.mocked(api.getSqlFile).mockImplementation(async (pid, fid) => ({
      file: (pid === 'proj_a' ? projA : projB).files.find((f) => f.id === fid)!,
      content: 'SELECT 1;',
    }));
    await useWorkspaceStore.getState().bootstrap();

    const origSessionId = useWorkspaceStore.getState().tabs[0].sessionId!;
    useWorkspaceStore.setState((s) => ({
      tabs: s.tabs.map((t) => ({
        ...t,
        sessionStatus: {
          sessionId: origSessionId,
          projectId: 'proj_a',
          connectionId: 'c1',
          kind: 'Sqlite',
          database: 'main',
          isOpen: true,
          inTransaction: true,
          transactionAborted: false,
          autoCommit: false,
          transactionDepth: 1,
        },
      })),
    }));

    // Switch to proj_b so proj_a is inactive
    await useWorkspaceStore.getState().selectProject('proj_b');

    // Remote 409 converts scratch_tx into a clean tracked file 'f_remote_only' absent from local projA.files
    const remoteSaveAsState = {
      ...initialState,
      tabsByProject: {
        ...initialState.tabsByProject,
        proj_a: [
          {
            tabId: 'scratch_tx',
            fileId: 'f_remote_only',
            title: 'Remote Saved Query',
            relativePath: 'queries/remote_saved.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 2, remoteSaveAsState))
      .mockResolvedValueOnce({ revision: 3, updatedAt: '2026-12-18T10:01:00Z', state: null });
    await flushWorkspaceState();

    // Returning to proj_a must NOT drop scratch_tx or orphan its session: recover it with sessionId + TX intact!
    await useWorkspaceStore.getState().selectProject('proj_a');
    const restored = useWorkspaceStore.getState().tabs;
    expect(restored).toHaveLength(1);
    expect(restored[0].tabId).toBe('scratch_tx');
    expect(restored[0].fileId).toBeNull();
    expect(restored[0].title).toContain('Recovered:');
    expect(restored[0].content).toBe('BEGIN; UPDATE orders SET status = 1;');
    expect(restored[0].sessionId).toBe(origSessionId);
    expect(restored[0].sessionStatus?.inTransaction).toBe(true);
  });

  it('defers 409 eviction while a pending BEGIN is executing on an inactive project so the new transaction session is kept', async () => {
    const initialState = {
      version: 1,
      activeProjectId: 'proj_a',
      activeTabIdByProject: { proj_a: 'tab_f1', proj_b: 'tab_fb1' },
      tabsByProject: {
        proj_a: [
          {
            tabId: 'tab_f1',
            fileId: 'f1',
            title: 'Active Customers',
            relativePath: 'queries/active.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
        proj_b: [
          {
            tabId: 'tab_fb1',
            fileId: 'fb1',
            title: 'Summary',
            relativePath: 'queries/summary.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'cb1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA, projB]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({ revision: 1, updatedAt: null, state: initialState });
    vi.mocked(api.getSqlFile).mockImplementation(async (pid, fid) => ({
      file: (pid === 'proj_a' ? projA : projB).files.find((f) => f.id === fid)!,
      content: 'SELECT 1;',
    }));
    await useWorkspaceStore.getState().bootstrap();

    const origSessionId = useWorkspaceStore.getState().tabs[0].sessionId!;

    // Start BEGIN on proj_a tab_f1 and keep it pending while switching to proj_b
    let resolveBegin!: (v: { session: NonNullable<ReturnType<typeof useWorkspaceStore.getState>['tabs'][0]['sessionStatus']>; error: null }) => void;
    vi.mocked(api.sessionTransaction).mockImplementationOnce(
      () => new Promise((resolve) => { resolveBegin = resolve; })
    );
    const pendingBegin = useWorkspaceStore.getState().executeTabTransactionAction('begin');
    expect(useWorkspaceStore.getState().tabs[0].isExecuting).toBe(true);

    // Switch to proj_b while BEGIN is still executing
    await useWorkspaceStore.getState().selectProject('proj_b');

    // Trigger a 409 for proj_a adding remote_a2 AND changing tab_f1 connection to c2 while BEGIN is in flight
    const conflictDuringBegin = {
      ...initialState,
      tabsByProject: {
        ...initialState.tabsByProject,
        proj_a: [
          { ...initialState.tabsByProject.proj_a[0], connectionId: 'c2' },
          {
            tabId: 'remote_a2',
            fileId: null,
            title: 'Remote A2',
            content: 'SELECT 2;',
            savedContent: 'SELECT 2;',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 2, conflictDuringBegin))
      .mockResolvedValueOnce({ revision: 3, updatedAt: '2026-12-18T10:01:00Z', state: null });
    await flushWorkspaceState();

    // Retry must preserve remote_a2 (not overwrite it with stale local cache) while keeping live tabsByProject.proj_a
    const retryCalls = vi.mocked(api.saveWorkspaceState).mock.calls;
    expect(retryCalls[retryCalls.length - 1][0].tabsByProject.proj_a?.map((t) => t.tabId)).toEqual(['tab_f1', 'remote_a2']);
    expect(useWorkspaceStore.getState().tabsByProject.proj_a?.[0].isExecuting).toBe(true);

    // Now BEGIN resolves while proj_b is still active!
    resolveBegin({
      session: {
        sessionId: origSessionId,
        projectId: 'proj_a',
        connectionId: 'c1',
        kind: 'Sqlite',
        database: 'main',
        isOpen: true,
        inTransaction: true,
        transactionAborted: false,
        autoCommit: false,
        transactionDepth: 1,
      },
      error: null,
    });
    await pendingBegin;

    // Returning to proj_a must restore BOTH remote_a2 AND tab_f1's live transaction session on c1!
    await useWorkspaceStore.getState().selectProject('proj_a');
    const restoredTabs = useWorkspaceStore.getState().tabs;
    expect(restoredTabs.map((t) => t.tabId)).toEqual(['tab_f1', 'remote_a2']);
    expect(restoredTabs[0].connectionId).toBe('c1');
    expect(restoredTabs[0].sessionId).toBe(origSessionId);
    expect(restoredTabs[0].sessionStatus?.inTransaction).toBe(true);
    expect(restoredTabs[0].isExecuting).toBe(false);
  });

  it('merges deferred remote edits on reactivation before BEGIN settles, handles SQL BEGIN, Close Saved, grid session ops, and session reset', async () => {
    const initialState = {
      version: 1,
      activeProjectId: 'proj_a',
      activeTabIdByProject: { proj_a: 'tab_f1', proj_b: 'tab_fb1' },
      tabsByProject: {
        proj_a: [
          {
            tabId: 'tab_f1',
            fileId: 'f1',
            title: 'Active Customers',
            relativePath: 'queries/active.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
        proj_b: [
          {
            tabId: 'tab_fb1',
            fileId: 'fb1',
            title: 'Summary',
            relativePath: 'queries/summary.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'cb1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA, projB]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({ revision: 1, updatedAt: null, state: initialState });
    vi.mocked(api.getSqlFile).mockImplementation(async (pid, fid) => ({
      file: (pid === 'proj_a' ? projA : projB).files.find((f) => f.id === fid)!,
      content: 'SELECT 1;',
    }));
    await useWorkspaceStore.getState().bootstrap();

    const origSessionId = useWorkspaceStore.getState().tabs[0].sessionId!;

    // 1. Start SQL BEGIN (adds historyQueryIds!) -> Close Saved must NOT close the executing tab
    let resolveQuery!: (v: Awaited<ReturnType<typeof api.executeQuery>>) => void;
    vi.mocked(api.executeQuery).mockImplementationOnce(
      () => new Promise((resolve) => { resolveQuery = resolve; })
    );
    const pendingSqlBegin = useWorkspaceStore.getState().runActiveQuery('BEGIN;');
    expect(useWorkspaceStore.getState().tabs[0].isExecuting).toBe(true);

    await useWorkspaceStore.getState().closeSavedTabs();
    expect(useWorkspaceStore.getState().tabs.map((t) => t.tabId)).toEqual(['tab_f1']);
    expect(api.closeSession).not.toHaveBeenCalled();

    // 2. Switch to proj_b while SQL BEGIN is running -> 409 adds remote_a2 AND must NOT be overwritten on retry!
    await useWorkspaceStore.getState().selectProject('proj_b');
    const conflictWithRemoteA2 = {
      ...initialState,
      tabsByProject: {
        ...initialState.tabsByProject,
        proj_a: [
          initialState.tabsByProject.proj_a[0],
          {
            tabId: 'remote_a2',
            fileId: null,
            title: 'Remote A2',
            content: 'SELECT 2;',
            savedContent: 'SELECT 2;',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 2, conflictWithRemoteA2))
      .mockResolvedValueOnce({ revision: 3, updatedAt: '2026-12-18T10:01:00Z', state: null });
    await flushWorkspaceState();
    const afterSqlBeginRetry = vi.mocked(api.saveWorkspaceState).mock.calls;
    expect(afterSqlBeginRetry[afterSqlBeginRetry.length - 1][0].tabsByProject.proj_a?.map((t) => t.tabId)).toEqual(['tab_f1', 'remote_a2']);

    // 3. Return to proj_a BEFORE SQL BEGIN settles -> remote_a2 must be merged and NOT lost on subsequent save!
    await useWorkspaceStore.getState().selectProject('proj_a');
    expect(useWorkspaceStore.getState().tabs.map((t) => t.tabId)).toEqual(['tab_f1', 'remote_a2']);
    expect(useWorkspaceStore.getState().tabs[0].isExecuting).toBe(true);
    expect(useWorkspaceStore.getState().tabs[0].sessionId).toBe(origSessionId);

    vi.mocked(api.saveWorkspaceState).mockResolvedValueOnce({ revision: 4, updatedAt: '2026-12-18T10:02:00Z', state: null });
    await flushWorkspaceState();
    const afterReactivateSave = vi.mocked(api.saveWorkspaceState).mock.calls;
    expect(afterReactivateSave[afterReactivateSave.length - 1][0].tabsByProject.proj_a?.map((t) => t.tabId)).toEqual(['tab_f1', 'remote_a2']);

    // Settle SQL BEGIN
    resolveQuery({
      queryId: useWorkspaceStore.getState().tabs[0].activeQueryId!,
      columns: [],
      rows: [],
      rowsAffected: 0,
      truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
      resultSets: [],
      durationMs: 5,
      session: {
        sessionId: origSessionId,
        projectId: 'proj_a',
        connectionId: 'c1',
        kind: 'Sqlite',
        database: 'main',
        isOpen: true,
        inTransaction: true,
        transactionAborted: false,
        autoCommit: false,
        transactionDepth: 1,
      },
    });
    await pendingSqlBegin;
    expect(useWorkspaceStore.getState().tabs[0].sessionStatus?.inTransaction).toBe(true);

    // 4. Pending grid apply session op (beginTabSessionOp) defers 409 eviction on inactive project
    useWorkspaceStore.getState().beginTabSessionOp('proj_a', 'tab_f1');
    await useWorkspaceStore.getState().selectProject('proj_b');
    const conflictDuringGridApply = {
      ...conflictWithRemoteA2,
      tabsByProject: {
        ...conflictWithRemoteA2.tabsByProject,
        proj_a: [
          ...conflictWithRemoteA2.tabsByProject.proj_a,
          {
            tabId: 'remote_a3',
            fileId: null,
            title: 'Remote A3',
            content: 'SELECT 3;',
            savedContent: 'SELECT 3;',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 5, conflictDuringGridApply))
      .mockResolvedValueOnce({ revision: 6, updatedAt: '2026-12-18T10:03:00Z', state: null });
    await flushWorkspaceState();
    expect(useWorkspaceStore.getState().tabsByProject.proj_a?.[0].pendingSessionOps).toBe(1);
    useWorkspaceStore.getState().updateTabSessionStatus('proj_a', 'tab_f1', {
      sessionId: origSessionId,
      projectId: 'proj_a',
      connectionId: 'c1',
      kind: 'Sqlite',
      database: 'main',
      isOpen: true,
      inTransaction: true,
      transactionAborted: false,
      autoCommit: false,
      transactionDepth: 2,
    });
    useWorkspaceStore.getState().endTabSessionOp('proj_a', 'tab_f1');
    await useWorkspaceStore.getState().selectProject('proj_a');
    expect(useWorkspaceStore.getState().tabs.map((t) => t.tabId)).toEqual(['tab_f1', 'remote_a2', 'remote_a3']);
    expect(useWorkspaceStore.getState().tabs[0].sessionStatus?.transactionDepth).toBe(2);

    // 5. Resetting a session while a 409 fires during closeSession must NOT resurrect the closed session
    // Clear inTransaction first so resetTabSession runs without confirmation dialog
    useWorkspaceStore.getState().updateTabSessionStatus('proj_a', 'tab_f1', {
      sessionId: origSessionId,
      projectId: 'proj_a',
      connectionId: 'c1',
      kind: 'Sqlite',
      database: 'main',
      isOpen: true,
      inTransaction: false,
      transactionAborted: false,
      autoCommit: true,
      transactionDepth: 0,
    });
    let resolveCloseSession!: (v: { closed: boolean }) => void;
    vi.mocked(api.closeSession).mockImplementationOnce(
      () => new Promise((resolve) => { resolveCloseSession = resolve; })
    );
    const pendingReset = useWorkspaceStore.getState().resetTabSession('tab_f1');
    await useWorkspaceStore.getState().selectProject('proj_b');
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 7, conflictWithRemoteA2))
      .mockResolvedValueOnce({ revision: 8, updatedAt: '2026-12-18T10:04:00Z', state: null });
    await flushWorkspaceState();
    resolveCloseSession({ closed: true });
    await pendingReset;

    await useWorkspaceStore.getState().selectProject('proj_a');
    expect(useWorkspaceStore.getState().tabs[0].sessionId).not.toBe(origSessionId);
    expect(useWorkspaceStore.getState().tabs[0].sessionStatus).toBeNull();
  });

  it('merges remote edits to a busy tab on reactivation, ignores bottomTab in 409 baseline, merges remote-only historyQueryIds, and blocks execution during session reset', async () => {
    const initialState = {
      version: 1,
      activeProjectId: 'proj_a',
      activeTabIdByProject: { proj_a: 'tab_f1', proj_b: 'tab_fb1' },
      tabsByProject: {
        proj_a: [
          {
            tabId: 'tab_f1',
            fileId: 'f1',
            title: 'Active Customers',
            relativePath: 'queries/active.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
            bottomTab: 'history' as const,
            historyQueryIds: ['q_local_1'],
          },
        ],
        proj_b: [
          {
            tabId: 'tab_fb1',
            fileId: 'fb1',
            title: 'Summary',
            relativePath: 'queries/summary.sql',
            isDirty: false,
            isPinned: false,
            connectionId: 'cb1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.listProjects).mockResolvedValueOnce([projA, projB]);
    vi.mocked(api.getWorkspaceState).mockResolvedValueOnce({ revision: 1, updatedAt: null, state: initialState });
    vi.mocked(api.getSqlFile).mockImplementation(async (pid, fid) => ({
      file: (pid === 'proj_a' ? projA : projB).files.find((f) => f.id === fid)!,
      content: 'SELECT 1;',
    }));
    await useWorkspaceStore.getState().bootstrap();

    const origSessionId = useWorkspaceStore.getState().tabs[0].sessionId!;

    // 1. Run SQL from History panel (bottomTab switches 'history' -> 'results'), switch to proj_b,
    // and trigger a 409 that BOTH edits the busy tab itself AND adds remote_a2.
    let resolveQuery!: (v: Awaited<ReturnType<typeof api.executeQuery>>) => void;
    vi.mocked(api.executeQuery).mockImplementationOnce(
      () => new Promise((resolve) => { resolveQuery = resolve; })
    );
    const pendingQuery = useWorkspaceStore.getState().runActiveQuery('BEGIN;');
    expect(useWorkspaceStore.getState().tabs[0].bottomTab).toBe('results');

    await useWorkspaceStore.getState().selectProject('proj_b');
    const conflictEditingBusyTab = {
      ...initialState,
      tabsByProject: {
        ...initialState.tabsByProject,
        proj_a: [
          {
            ...initialState.tabsByProject.proj_a[0],
            isDirty: true,
            isPinned: true,
            content: 'SELECT remote_edit_on_busy_tab;',
            savedContent: 'SELECT 1;',
            historyQueryIds: ['q_local_1', 'q_remote_2'],
          },
          {
            tabId: 'remote_a2',
            fileId: null,
            title: 'Remote A2',
            content: 'SELECT 2;',
            savedContent: 'SELECT 2;',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 2, conflictEditingBusyTab))
      .mockResolvedValueOnce({ revision: 3, updatedAt: '2026-12-18T10:01:00Z', state: null });
    await flushWorkspaceState();

    // Return to proj_a BEFORE BEGIN settles -> must preserve remote edits on tab_f1 AND keep live execution/session!
    await useWorkspaceStore.getState().selectProject('proj_a');
    expect(useWorkspaceStore.getState().tabs.map((t) => t.tabId)).toEqual(['tab_f1', 'remote_a2']);
    expect(useWorkspaceStore.getState().tabs[0].content).toBe('SELECT remote_edit_on_busy_tab;');
    expect(useWorkspaceStore.getState().tabs[0].isDirty).toBe(true);
    expect(useWorkspaceStore.getState().tabs[0].isPinned).toBe(true);
    expect(useWorkspaceStore.getState().tabs[0].isExecuting).toBe(true);
    expect(useWorkspaceStore.getState().tabs[0].sessionId).toBe(origSessionId);
    expect(useWorkspaceStore.getState().tabs[0].historyQueryIds).toContain('q_remote_2');

    // Next save must preserve the remote draft on tab_f1
    vi.mocked(api.saveWorkspaceState).mockResolvedValueOnce({ revision: 4, updatedAt: '2026-12-18T10:02:00Z', state: null });
    await flushWorkspaceState();
    const afterReactivate = vi.mocked(api.saveWorkspaceState).mock.calls;
    expect(afterReactivate[afterReactivate.length - 1][0].tabsByProject.proj_a?.[0].content).toBe('SELECT remote_edit_on_busy_tab;');

    // Settle the query
    resolveQuery({
      queryId: useWorkspaceStore.getState().tabs[0].activeQueryId!,
      columns: [],
      rows: [],
      rowsAffected: 0,
      truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
      resultSets: [],
      durationMs: 5,
      session: {
        sessionId: origSessionId,
        projectId: 'proj_a',
        connectionId: 'c1',
        kind: 'Sqlite',
        database: 'main',
        isOpen: true,
        inTransaction: false,
        transactionAborted: false,
        autoCommit: true,
        transactionDepth: 0,
      },
    });
    await pendingQuery;

    // 2. When ONLY historyQueryIds differ on a 409 for an inactive project, remote historyQueryIds are merged on retry
    await useWorkspaceStore.getState().selectProject('proj_b');
    const currentSnapshotA = vi.mocked(api.saveWorkspaceState).mock.calls.at(-1)![0].tabsByProject.proj_a!;
    const conflictHistoryOnly = {
      ...conflictEditingBusyTab,
      tabsByProject: {
        ...conflictEditingBusyTab.tabsByProject,
        proj_a: [
          { ...currentSnapshotA[0], historyQueryIds: [...(currentSnapshotA[0].historyQueryIds ?? []), 'q_remote_only_99'] },
          currentSnapshotA[1],
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 5, conflictHistoryOnly))
      .mockResolvedValueOnce({ revision: 6, updatedAt: '2026-12-18T10:03:00Z', state: null });
    await flushWorkspaceState();
    const afterHistoryMerge = vi.mocked(api.saveWorkspaceState).mock.calls;
    expect(afterHistoryMerge[afterHistoryMerge.length - 1][0].tabsByProject.proj_a?.[0].historyQueryIds).toContain('q_remote_only_99');

    // 3. Starting queries, transaction actions, paging, sorting, filtering, or reruns while resetTabSession
    // awaits closeSession must all be blocked (while intentional grid-apply reruns remain allowed outside reset)
    await useWorkspaceStore.getState().selectProject('proj_a');
    useWorkspaceStore.setState((s) => ({
      tabs: s.tabs.map((t, i) =>
        i === 0
          ? {
              ...t,
              queryResult: {
                queryId: 'q_prev',
                columns: [],
                rows: [],
                rowsAffected: 0,
                truncated: false,
                editability: { editable: false, keyColumns: [], editableColumns: [] },
                resultSets: [],
                durationMs: 1,
                canFilter: true,
              },
              resultTarget: {
                projectId: 'proj_a',
                connectionId: 'c1',
                database: null,
                sessionId: origSessionId,
                sql: 'SELECT 1;',
                queryId: 'q_prev',
                safeToRefresh: true,
                canPageAndSort: true,
              },
            }
          : t
      ),
    }));
    const prevTarget = useWorkspaceStore.getState().tabs[0].resultTarget!;
    let resolveClose!: (v: { closed: boolean }) => void;
    vi.mocked(api.closeSession).mockImplementationOnce(
      () => new Promise((resolve) => { resolveClose = resolve; })
    );
    const pendingReset = useWorkspaceStore.getState().resetTabSession('tab_f1');
    // Switch away, trigger a 409 with a NEW remote tab while closeSession is pending, then reactivate proj_a
    // before closeSession resolves: isResettingSession must survive deferred reconciliation so rerunTabQuery stays blocked!
    await useWorkspaceStore.getState().selectProject('proj_b');
    const conflictDuringReset = {
      ...conflictEditingBusyTab,
      tabsByProject: {
        ...conflictEditingBusyTab.tabsByProject,
        proj_a: [
          ...conflictEditingBusyTab.tabsByProject.proj_a,
          {
            tabId: 'remote_a_reset',
            fileId: null,
            title: 'Remote During Reset',
            content: 'SELECT 99;',
            savedContent: 'SELECT 99;',
            isDirty: false,
            isPinned: false,
            connectionId: 'c1',
            database: null,
          },
        ],
      },
    };
    vi.mocked(api.saveWorkspaceState)
      .mockRejectedValueOnce(new EngineError('Stale', undefined, 409, 7, conflictDuringReset))
      .mockResolvedValueOnce({ revision: 8, updatedAt: '2026-12-18T10:04:00Z', state: null });
    await flushWorkspaceState();
    await useWorkspaceStore.getState().selectProject('proj_a');
    expect(useWorkspaceStore.getState().tabs.map((t) => t.tabId)).toEqual(['tab_f1', 'remote_a2', 'remote_a_reset']);
    expect(useWorkspaceStore.getState().tabs[0].isResettingSession).toBe(true);

    const executeCallsBefore = vi.mocked(api.executeQuery).mock.calls.length;
    const txCallsBefore = vi.mocked(api.sessionTransaction).mock.calls.length;
    await useWorkspaceStore.getState().runActiveQuery('SELECT 42;');
    await useWorkspaceStore.getState().executeTabTransactionAction('begin');
    await useWorkspaceStore.getState().goToResultPage(2);
    await useWorkspaceStore.getState().setGridPageSize(50);
    await useWorkspaceStore.getState().sortActiveResult('id', 'asc');
    await useWorkspaceStore.getState().filterActiveResult([{ column: 'id', operator: 'equals', value: '1' }]);
    await useWorkspaceStore.getState().rerunTabQuery('proj_a', 'tab_f1', prevTarget);
    expect(vi.mocked(api.executeQuery).mock.calls.length).toBe(executeCallsBefore);
    expect(vi.mocked(api.sessionTransaction).mock.calls.length).toBe(txCallsBefore);
    resolveClose({ closed: true });
    await pendingReset;
    const replacedSessionId = useWorkspaceStore.getState().tabs[0].sessionId!;
    expect(replacedSessionId).not.toBe(origSessionId);
    expect(useWorkspaceStore.getState().tabs[0].sessionStatus).toBeNull();

    // 4. Stale session status for the replaced session is ignored; intentional grid-apply rerun still works
    useWorkspaceStore.getState().updateTabSessionStatus('proj_a', 'tab_f1', {
      sessionId: origSessionId,
      projectId: 'proj_a',
      connectionId: 'c1',
      kind: 'Sqlite',
      database: 'main',
      isOpen: true,
      inTransaction: true,
      transactionAborted: false,
      autoCommit: false,
      transactionDepth: 1,
    });
    expect(useWorkspaceStore.getState().tabs[0].sessionStatus).toBeNull();

    useWorkspaceStore.getState().beginTabSessionOp('proj_a', 'tab_f1');
    vi.mocked(api.executeQuery).mockResolvedValueOnce({
      queryId: 'q_refresh',
      columns: [],
      rows: [],
      rowsAffected: 0,
      truncated: false,
      editability: { editable: false, keyColumns: [], editableColumns: [] },
      resultSets: [],
      durationMs: 2,
    });
    await useWorkspaceStore.getState().rerunTabQuery('proj_a', 'tab_f1', { ...prevTarget, sessionId: replacedSessionId });
    useWorkspaceStore.getState().endTabSessionOp('proj_a', 'tab_f1');
    expect(vi.mocked(api.executeQuery).mock.calls.length).toBe(executeCallsBefore + 1);
  });
});
