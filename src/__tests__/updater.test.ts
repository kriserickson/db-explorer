import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectManifest } from '../api/types';
import type { EditorTab } from '../store/useWorkspaceStore';

const mockInvoke = vi.fn();
const mockCheck = vi.fn();
const mockRelaunch = vi.fn();
const mockConfirmDialog = vi.fn();
const mockIsTauriRuntime = vi.fn();

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: () => mockCheck(),
}));

vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: () => mockRelaunch(),
}));

vi.mock('../store/useDialogStore', () => ({
  confirmDialog: (opts: unknown) => mockConfirmDialog(opts),
}));

vi.mock('../utils/nativeDialogs', () => ({
  isTauriRuntime: () => mockIsTauriRuntime(),
}));

import { useWorkspaceStore } from '../store/useWorkspaceStore';
import {
  GITHUB_RELEASES_URL,
  checkForAppUpdate,
  checkForUpdates,
  collectUnsavedWork,
  compareVersions,
  installNativeUpdate,
  isAppUpdaterAvailable,
  isUpdateOperationInFlight,
  openExternalUrl,
  type NativeUpdateDownloadEvent,
} from '../utils/updater';

function makeTab(overrides: Partial<EditorTab>): EditorTab {
  return {
    tabId: 't1',
    fileId: 'f1',
    title: 'Query 1',
    content: 'SELECT 1;',
    savedContent: 'SELECT 1;',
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
    ...overrides,
  };
}

const projA: ProjectManifest = {
  id: 'proj_a',
  name: 'Alpha',
  rootPath: '/a',
  files: [],
  connections: [],
  sshProfiles: [],
};

const projB: ProjectManifest = {
  id: 'proj_b',
  name: 'Beta',
  rootPath: '/b',
  files: [],
  connections: [],
  sshProfiles: [],
};

describe('updater', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsTauriRuntime.mockReturnValue(true);
    mockInvoke.mockResolvedValue(true);
    useWorkspaceStore.setState({
      projects: [projA, projB],
      activeProjectId: 'proj_a',
      tabs: [],
      activeTabId: null,
      tabsByProject: {},
      activeTabIdByProject: {},
    });
  });

  it('isAppUpdaterAvailable returns false when Tauri disables updater plugin', async () => {
    mockInvoke.mockResolvedValueOnce(false);
    expect(await isAppUpdaterAvailable()).toBe(false);

    mockIsTauriRuntime.mockReturnValueOnce(false);
    expect(await isAppUpdaterAvailable()).toBe(false);
  });

  it('collectUnsavedWork finds dirty files and non-empty scratch tabs across active and background projects', () => {
    const unsaved = collectUnsavedWork({
      projects: [projA, projB],
      activeProjectId: 'proj_a',
      tabs: [
        makeTab({ tabId: 't_clean', fileId: 'f1', title: 'Clean', content: 'SELECT 1;', savedContent: 'SELECT 1;', isDirty: false }),
        makeTab({ tabId: 't_dirty', fileId: 'f2', title: 'Dirty Active', content: 'SELECT 2;', savedContent: 'SELECT 1;', isDirty: true }),
        makeTab({ tabId: 't_empty_scratch', fileId: null, title: 'Empty Scratch', content: '   ', savedContent: '', isDirty: false }),
      ],
      tabsByProject: {
        proj_a: [
          makeTab({ tabId: 't_dirty', fileId: 'f2', title: 'Dirty Active', content: 'SELECT 2;', savedContent: 'SELECT 1;', isDirty: true }),
        ],
        proj_b: [
          makeTab({ tabId: 't_bg_scratch', fileId: null, title: 'Scratch 2', content: 'SELECT * FROM users;', savedContent: '', isDirty: true }),
        ],
      },
    });

    expect(unsaved.map((u) => `${u.projectName}:${u.title}:${u.isScratch}`)).toEqual([
      'Alpha:Dirty Active:false',
      'Beta:Scratch 2:true',
    ]);
  });

  it('warns and blocks update installation when unsaved SQL exists in another project and user cancels', async () => {
    useWorkspaceStore.setState({
      projects: [projA, projB],
      activeProjectId: 'proj_a',
      tabs: [makeTab({ tabId: 't_clean', isDirty: false })],
      tabsByProject: {
        proj_b: [makeTab({ tabId: 't_bg', fileId: null, title: 'Scratch Beta', content: 'DELETE FROM tmp;', isDirty: true })],
      },
    });

    const downloadAndInstall = vi.fn().mockResolvedValue(undefined);
    mockCheck.mockResolvedValueOnce({ version: '0.2.0', body: 'Fixes', downloadAndInstall });
    mockConfirmDialog.mockResolvedValueOnce(false);

    const status = vi.fn();
    await checkForAppUpdate(status);

    expect(mockConfirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        destructive: true,
        confirmLabel: 'Discard Unsaved Work & Install',
      })
    );
    expect(mockConfirmDialog.mock.calls[0][0].message).toContain('Scratch Beta');
    expect(mockConfirmDialog.mock.calls[0][0].message).toContain('[Beta]');
    expect(downloadAndInstall).not.toHaveBeenCalled();
    expect(mockRelaunch).not.toHaveBeenCalled();
  });

  it('blocks downloadAndInstall if new unsaved SQL appears while confirm dialog is open', async () => {
    const downloadAndInstall = vi.fn().mockResolvedValue(undefined);
    mockCheck.mockResolvedValueOnce({ version: '0.2.0', body: '', downloadAndInstall });
    mockConfirmDialog.mockImplementationOnce(async () => {
      // Simulate user editing a tab before clicking confirm
      useWorkspaceStore.setState({
        tabs: [makeTab({ tabId: 't_new', fileId: null, title: 'New Scratch', content: 'SELECT 42;', isDirty: true })],
      });
      return true;
    });

    const status = vi.fn();
    await checkForAppUpdate(status);

    expect(downloadAndInstall).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(expect.stringMatching(/blocked.*unsaved/i));
  });

  it('allows only one update operation in flight at a time', async () => {
    let resolveDownload!: () => void;
    const downloadAndInstall = vi.fn(
      () => new Promise<void>((r) => { resolveDownload = r; })
    );
    mockCheck.mockResolvedValue({ version: '0.2.0', body: '', downloadAndInstall });
    mockConfirmDialog.mockResolvedValue(true);
    mockRelaunch.mockResolvedValue(undefined);

    const status = vi.fn();
    const first = checkForAppUpdate(status);
    // Wait until downloadAndInstall is actively in progress
    await vi.waitFor(() => expect(downloadAndInstall).toHaveBeenCalledTimes(1));
    expect(isUpdateOperationInFlight()).toBe(true);

    // Concurrent second call must be ignored completely
    await checkForAppUpdate(status);
    expect(mockCheck).toHaveBeenCalledTimes(1);
    expect(mockConfirmDialog).toHaveBeenCalledTimes(1);
    expect(downloadAndInstall).toHaveBeenCalledTimes(1);

    resolveDownload();
    await first;
    expect(isUpdateOperationInFlight()).toBe(false);
    expect(mockRelaunch).toHaveBeenCalledTimes(1);
  });

  it('compareVersions handles v-prefixes, numeric segments, and prereleases', () => {
    expect(compareVersions('0.2.0', '0.1.0')).toBeGreaterThan(0);
    expect(compareVersions('v1.10.0', '1.2.9')).toBeGreaterThan(0);
    expect(compareVersions('v0.1.0', '0.1.0')).toBe(0);
    expect(compareVersions('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.1')).toBeGreaterThan(0);
    expect(compareVersions('0.1.0', '0.2.0')).toBeLessThan(0);
  });

  it('falls back to GitHub Releases when native updater is unavailable', async () => {
    mockIsTauriRuntime.mockReturnValue(false);
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v0.3.0',
        name: 'DB Explorer v0.3.0',
        body: 'Added Help menu & updater',
        html_url: 'https://github.com/kriserickson/db-explorer/releases/tag/v0.3.0',
      }),
    });

    const result = await checkForUpdates('0.1.0', mockFetch as unknown as typeof fetch);
    expect(result).toEqual({
      status: 'update-available',
      currentVersion: '0.1.0',
      latestVersion: '0.3.0',
      releaseName: 'DB Explorer v0.3.0',
      releaseNotes: 'Added Help menu & updater',
      releaseUrl: 'https://github.com/kriserickson/db-explorer/releases/tag/v0.3.0',
      publishedAt: undefined,
      canAutoUpdate: false,
    });
  });

  it('falls back to GitHub Releases when native updater check throws', async () => {
    mockCheck.mockRejectedValueOnce(new Error('platform not found in latest.json'));
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v0.1.0',
        html_url: 'https://github.com/kriserickson/db-explorer/releases/tag/v0.1.0',
      }),
    });

    const result = await checkForUpdates('0.1.0', mockFetch as unknown as typeof fetch);
    expect(result).toEqual({
      status: 'up-to-date',
      currentVersion: '0.1.0',
      latestVersion: '0.1.0',
      canAutoUpdate: false,
      releaseUrl: 'https://github.com/kriserickson/db-explorer/releases/tag/v0.1.0',
      publishedAt: undefined,
    });
  });

  it('reports no-releases when GitHub returns 404', async () => {
    mockIsTauriRuntime.mockReturnValue(false);
    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 404,
    });

    const result = await checkForUpdates('0.1.0', mockFetch as unknown as typeof fetch);
    expect(result).toEqual({
      status: 'no-releases',
      currentVersion: '0.1.0',
      canAutoUpdate: false,
      releaseUrl: GITHUB_RELEASES_URL,
    });
  });

  it('installNativeUpdate uses download() then install(), reports progress, and relaunches', async () => {
    const progressEvents: { phase: string; percent: number | null }[] = [];
    const callOrder: string[] = [];
    const download = vi.fn(async (onEvent?: (e: NativeUpdateDownloadEvent) => void) => {
      callOrder.push('download');
      onEvent?.({ event: 'Started', data: { contentLength: 100 } });
      onEvent?.({ event: 'Progress', data: { chunkLength: 50 } });
      onEvent?.({ event: 'Finished' });
    });
    const install = vi.fn(async () => {
      callOrder.push('install');
    });
    mockRelaunch.mockImplementationOnce(async () => {
      callOrder.push('relaunch');
    });

    const outcome = await installNativeUpdate(
      { version: '0.2.0', body: 'Fixes', download, install },
      {
        skipConfirmationWhenClean: true,
        onProgress: (p) => progressEvents.push({ phase: p.phase, percent: p.percent }),
      }
    );

    expect(outcome).toEqual({ status: 'installed' });
    expect(callOrder).toEqual(['download', 'install', 'relaunch']);
    expect(progressEvents).toEqual([
      { phase: 'starting', percent: null },
      { phase: 'downloading', percent: 0 },
      { phase: 'downloading', percent: 50 },
      { phase: 'downloading', percent: 100 },
      { phase: 'installing', percent: 100 },
    ]);
    expect(mockRelaunch).toHaveBeenCalledTimes(1);
  });

  it('blocks install() and relaunch() if new unsaved SQL is written while download() is pending', async () => {
    let resolveDownload!: () => void;
    const download = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveDownload = r;
        })
    );
    const install = vi.fn().mockResolvedValue(undefined);
    const status = vi.fn();

    const pending = installNativeUpdate(
      { version: '0.2.0', body: 'Fixes', download, install },
      { skipConfirmationWhenClean: true, setStatus: status }
    );

    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));

    // User closes Help and writes new unsaved SQL while download is in progress
    useWorkspaceStore.setState({
      tabs: [
        makeTab({
          tabId: 't_during_download',
          fileId: null,
          title: 'Scratch During Download',
          content: 'SELECT 999;',
          isDirty: true,
        }),
      ],
    });

    resolveDownload();
    const outcome = await pending;

    expect(outcome.status).toBe('blocked');
    expect(install).not.toHaveBeenCalled();
    expect(mockRelaunch).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(expect.stringMatching(/blocked.*during download/i));
  });

  it('openExternalUrl uses Tauri opener command in desktop runtime and rejects non-https URLs', async () => {
    await expect(openExternalUrl('http://example.com')).rejects.toThrow(/https:\/\//i);

    mockInvoke.mockResolvedValueOnce(undefined);
    await openExternalUrl(GITHUB_RELEASES_URL);
    expect(mockInvoke).toHaveBeenCalledWith('open_external_url', { url: GITHUB_RELEASES_URL });
  });
});
