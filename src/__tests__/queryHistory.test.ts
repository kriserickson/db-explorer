import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import type { ExecuteQueryResponse, QueryRunItem } from '../api/types';
import { getQueryHistoryRuns, useWorkspaceStore } from '../store/useWorkspaceStore';
import { offerAzureFirewallRule } from '../utils/azureFirewall';

vi.mock('../api/client', () => ({ api: { executeQuery: vi.fn(), listQueryRuns: vi.fn() } }));
vi.mock('../utils/azureFirewall', () => ({ offerAzureFirewallRule: vi.fn() }));

const state = useWorkspaceStore.getState;
const run = (id: string, fileId: string | null = null): QueryRunItem => ({
  id, fileId, projectId: 'project', connectionId: 'conn', sqlText: 'SELECT 1', startedAt: '', durationMs: 1, rowCount: 1,
});
const response = (queryId: string): ExecuteQueryResponse => ({
  queryId, columns: [], rows: [], rowsAffected: 0, durationMs: 1, truncated: false, canFilter: true,
  editability: { editable: false, keyColumns: [], editableColumns: [] },
});

function history() {
  const { tabs, activeTabId, queryRuns } = state();
  return getQueryHistoryRuns(queryRuns, tabs.find((tab) => tab.tabId === activeTabId) ?? null);
}

describe('query history', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useWorkspaceStore.setState({ ...useWorkspaceStore.getInitialState(), activeProjectId: 'project' });
    state().openScratchTab({ connectionId: 'conn', content: 'SELECT 1' });
    vi.mocked(api.executeQuery).mockImplementation(async (_, _conn, _sql, _file, _db, id) => response(id!));
    vi.mocked(api.listQueryRuns).mockImplementation(async () =>
      vi.mocked(api.executeQuery).mock.calls.map((args) => run(args[5]!, args[3])).reverse()
    );
  });

  it('keeps identical scratch queries separate and remembers the scope on each tab', async () => {
    const first = state().tabs[0].tabId;
    await state().runActiveQuery();
    const [firstRun] = history();
    state().setActiveHistoryScope('all');
    state().openScratchTab({ connectionId: 'conn', content: 'SELECT 1' });
    expect(history()).toEqual([]);
    await state().runActiveQuery();
    const [secondRun] = state().queryRuns;
    expect(history()).toEqual([secondRun]);
    state().setActiveTab(first);
    expect(history()).toEqual([secondRun, firstRun]);
    state().setActiveHistoryScope('tab');
    expect(history()).toEqual([firstRun]);
  });

  it('includes earlier file runs and pre-save scratch runs once, in project order', async () => {
    await state().runActiveQuery();
    const [scratch] = state().queryRuns;
    const tab = { ...state().tabs[0], fileId: 'file' };
    const saved = run('saved', 'file');
    const recent = run('recent', 'file');
    const runs = [recent, run('other', 'other-file'), scratch, run('unrelated'), saved];
    expect(getQueryHistoryRuns(runs, { ...tab, historyQueryIds: [scratch.id, recent.id] }))
      .toEqual([recent, scratch, saved]);
    expect(getQueryHistoryRuns(runs, { ...tab, historyQueryIds: undefined })).toEqual([recent, saved]);
    expect(getQueryHistoryRuns(runs, null)).toEqual([]);
  });

  it('tracks both attempts on the original external tab when switching during a retry', async () => {
    state().openScratchTab({ externalPath: '/private/external.sql', connectionId: 'conn' });
    const [scratch, external] = state().tabs;
    vi.mocked(api.executeQuery).mockImplementationOnce(async (_, _conn, _sql, _file, _db, id) => ({
      ...response(id!), error: 'Blocked',
      azureFirewall: { ticket: 't', ipAddress: '192.0.2.1', server: 'test', subscription: 'sub' },
    }));
    vi.mocked(offerAzureFirewallRule).mockImplementationOnce(async () => {
      state().setActiveTab(scratch.tabId);
      return true;
    });
    await state().runActiveQuery('SELECT 1');
    expect(history()).toEqual([]);
    state().setActiveTab(external.tabId);
    expect(history()).toHaveLength(2);
    expect(new Set(history().map((item) => item.id)).size).toBe(2);
    expect(JSON.stringify(vi.mocked(api.executeQuery).mock.calls)).not.toContain('/private/');
  });

  it('refreshes history on a failed filter while retaining the original result', async () => {
    await state().runActiveQuery();
    const original = state().tabs[0].queryResult;
    vi.mocked(api.executeQuery).mockImplementationOnce(async (_, _conn, _sql, _file, _db, id) =>
      ({ ...response(id!), error: 'Invalid filter' }));
    await state().filterActiveResult([]);
    expect(state().tabs[0].queryResult).toBe(original);
    expect(history()).toHaveLength(2);
  });

  it('bounds tab IDs to the most recent 100 attempts', async () => {
    vi.mocked(api.listQueryRuns).mockResolvedValue([]);
    for (let i = 0; i < 101; i++) await state().runActiveQuery();
    expect(api.listQueryRuns).toHaveBeenLastCalledWith('project', 100);
    expect(state().tabs[0].historyQueryIds).toEqual(vi.mocked(api.executeQuery).mock.calls.slice(1).map((args) => args[5]));
  });
});
