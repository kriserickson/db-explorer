import { version as sourceVersion } from '../../package.json';
import { confirmDialog } from '../store/useDialogStore';
import { useWorkspaceStore, type EditorTab } from '../store/useWorkspaceStore';
import { isTauriRuntime } from './nativeDialogs';

export const GITHUB_RELEASES_URL = 'https://github.com/kriserickson/db-explorer/releases';
export const GITHUB_LATEST_RELEASE_API_URL =
  'https://api.github.com/repos/kriserickson/db-explorer/releases/latest';

export interface UnsavedTabSummary {
  projectId: string;
  projectName: string;
  tabId: string;
  title: string;
  isScratch: boolean;
  content: string;
}

interface WorkspaceSnapshot {
  projects: { id: string; name: string }[];
  activeProjectId: string | null;
  tabs: EditorTab[];
  tabsByProject: Record<string, EditorTab[]>;
}

export interface NativeUpdateDownloadEvent {
  event: 'Started' | 'Progress' | 'Finished';
  data?: {
    contentLength?: number;
    chunkLength?: number;
  };
}

export interface NativeUpdateHandle {
  version: string;
  body?: string | null;
  download?: (
    onEvent?: (event: NativeUpdateDownloadEvent) => void
  ) => Promise<void>;
  install?: () => Promise<void>;
  downloadAndInstall?: (
    onEvent?: (event: NativeUpdateDownloadEvent) => void
  ) => Promise<void>;
}

export interface UpdateDownloadProgress {
  phase: 'starting' | 'downloading' | 'installing';
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export type UpdateCheckResult =
  | {
      status: 'up-to-date';
      currentVersion: string;
      latestVersion: string;
      canAutoUpdate: boolean;
      releaseUrl: string;
      publishedAt?: string;
    }
  | {
      status: 'update-available';
      currentVersion: string;
      latestVersion: string;
      releaseName?: string;
      releaseNotes: string;
      releaseUrl: string;
      publishedAt?: string;
      canAutoUpdate: boolean;
      nativeUpdate?: NativeUpdateHandle;
    }
  | {
      status: 'no-releases';
      currentVersion: string;
      canAutoUpdate: boolean;
      releaseUrl: string;
    }
  | {
      status: 'error';
      currentVersion: string;
      message: string;
      canAutoUpdate: boolean;
      releaseUrl: string;
    };

export type InstallUpdateOutcome =
  | { status: 'installed' }
  | { status: 'cancelled'; message: string }
  | { status: 'blocked'; message: string }
  | { status: 'busy'; message: string }
  | { status: 'error'; message: string };

interface GitHubReleaseResponse {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  published_at?: string;
}

let updateInFlight = false;

export function isUpdateOperationInFlight(): boolean {
  return updateInFlight;
}

function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

interface ParsedSemver {
  core: [number, number, number];
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = normalizeVersion(raw).split('+')[0] ?? '';
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) return null;
  return {
    core: [
      Number.parseInt(match[1] ?? '0', 10),
      Number.parseInt(match[2] ?? '0', 10),
      Number.parseInt(match[3] ?? '0', 10),
    ],
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

/**
 * Compares two semantic version strings (with optional leading `v`).
 * Returns > 0 if `a > b`, < 0 if `a < b`, and 0 if equal.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return normalizeVersion(a).localeCompare(normalizeVersion(b), undefined, { numeric: true });
  }

  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) {
      return pa.core[i] - pb.core[i];
    }
  }

  // Release version > prerelease version (e.g. 1.0.0 > 1.0.0-beta.1)
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const numA = /^\d+$/.test(idA) ? Number.parseInt(idA, 10) : null;
    const numB = /^\d+$/.test(idB) ? Number.parseInt(idB, 10) : null;
    if (numA !== null && numB !== null) return numA - numB;
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    return idA < idB ? -1 : 1;
  }

  return 0;
}

export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!trimmed.startsWith('https://')) {
    throw new Error('Only https:// URLs can be opened externally.');
  }

  if (isTauriRuntime()) {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('open_external_url', { url: trimmed });
    return;
  }

  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(trimmed, '_blank', 'noopener,noreferrer');
  }
}

/**
 * Inspects both the active project tabs and all background project tabs in `tabsByProject`
 * to find any unsaved SQL file edits or non-empty in-memory scratch consoles that would be
 * lost on application restart/update installation.
 */
export function collectUnsavedWork(state: WorkspaceSnapshot): UnsavedTabSummary[] {
  const projectNames = new Map(state.projects.map((p) => [p.id, p.name]));
  const result: UnsavedTabSummary[] = [];

  const scanProjectTabs = (projectId: string, tabList: EditorTab[]) => {
    const projectName = projectNames.get(projectId) ?? projectId;
    for (const tab of tabList) {
      const isScratch = tab.fileId === null;
      const hasUnsavedContent = isScratch
        ? tab.content.trim().length > 0
        : tab.isDirty || tab.content !== tab.savedContent;

      if (hasUnsavedContent) {
        result.push({
          projectId,
          projectName,
          tabId: tab.tabId,
          title: tab.title,
          isScratch,
          content: tab.content,
        });
      }
    }
  };

  if (state.activeProjectId) {
    scanProjectTabs(state.activeProjectId, state.tabs);
  }
  for (const [projectId, tabList] of Object.entries(state.tabsByProject)) {
    if (projectId === state.activeProjectId) continue;
    scanProjectTabs(projectId, tabList);
  }

  return result;
}

function fingerprintUnsaved(items: UnsavedTabSummary[]): string {
  return items
    .map((u) => `${u.projectId}\0${u.tabId}\0${u.content.length}\0${u.content}`)
    .sort()
    .join('\u001f');
}

function formatUnsavedList(items: UnsavedTabSummary[], activeProjectId: string | null): string {
  const maxShown = 6;
  const lines = items.slice(0, maxShown).map((u) => {
    const kind = u.isScratch ? 'scratch console' : 'unsaved file';
    const projSuffix = u.projectId !== activeProjectId ? ` [${u.projectName}]` : '';
    return `• ${u.title} (${kind}${projSuffix})`;
  });
  if (items.length > maxShown) {
    lines.push(`• …and ${items.length - maxShown} more`);
  }
  return lines.join('\n');
}

export async function isAppUpdaterAvailable(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const enabled = await invoke<boolean>('is_updater_enabled');
    return Boolean(enabled);
  } catch {
    return false;
  }
}

export async function checkGitHubLatestRelease(
  currentVersion: string,
  fetchFn: typeof fetch = fetch
): Promise<UpdateCheckResult> {
  const normalizedCurrent = normalizeVersion(currentVersion);
  try {
    const response = await fetchFn(GITHUB_LATEST_RELEASE_API_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
      },
    });

    if (response.status === 404) {
      return {
        status: 'no-releases',
        currentVersion: normalizedCurrent,
        canAutoUpdate: false,
        releaseUrl: GITHUB_RELEASES_URL,
      };
    }

    if (!response.ok) {
      return {
        status: 'error',
        currentVersion: normalizedCurrent,
        message: `GitHub returned HTTP ${response.status} while checking releases.`,
        canAutoUpdate: false,
        releaseUrl: GITHUB_RELEASES_URL,
      };
    }

    const data = (await response.json()) as GitHubReleaseResponse;
    const latestTag = (data.tag_name ?? '').trim();
    if (!latestTag) {
      return {
        status: 'no-releases',
        currentVersion: normalizedCurrent,
        canAutoUpdate: false,
        releaseUrl: GITHUB_RELEASES_URL,
      };
    }

    const latestVersion = normalizeVersion(latestTag);
    const releaseUrl =
      typeof data.html_url === 'string' && data.html_url.startsWith('https://')
        ? data.html_url
        : `${GITHUB_RELEASES_URL}/tag/${encodeURIComponent(latestTag)}`;

    if (compareVersions(latestVersion, normalizedCurrent) > 0) {
      return {
        status: 'update-available',
        currentVersion: normalizedCurrent,
        latestVersion,
        releaseName: data.name?.trim() || `DB Explorer v${latestVersion}`,
        releaseNotes: data.body?.trim() ?? '',
        releaseUrl,
        publishedAt: data.published_at,
        canAutoUpdate: false,
      };
    }

    return {
      status: 'up-to-date',
      currentVersion: normalizedCurrent,
      latestVersion,
      canAutoUpdate: false,
      releaseUrl,
      publishedAt: data.published_at,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: 'error',
      currentVersion: normalizedCurrent,
      message: `Could not reach GitHub Releases: ${msg}`,
      canAutoUpdate: false,
      releaseUrl: GITHUB_RELEASES_URL,
    };
  }
}

/**
 * Checks for updates using Tauri's signed auto-updater when available,
 * and falls back to the GitHub Releases API so every platform can check
 * for new versions and open the release page when auto-update is unavailable.
 */
export async function checkForUpdates(
  currentVersion: string = sourceVersion,
  fetchFn: typeof fetch = fetch
): Promise<UpdateCheckResult> {
  const normalizedCurrent = normalizeVersion(currentVersion);

  if (await isAppUpdaterAvailable()) {
    try {
      const { check } = await import('@tauri-apps/plugin-updater');
      const update = (await check()) as NativeUpdateHandle | null;
      if (!update) {
        return {
          status: 'up-to-date',
          currentVersion: normalizedCurrent,
          latestVersion: normalizedCurrent,
          canAutoUpdate: true,
          releaseUrl: GITHUB_RELEASES_URL,
        };
      }

      const latestVersion = normalizeVersion(update.version);
      return {
        status: 'update-available',
        currentVersion: normalizedCurrent,
        latestVersion,
        releaseName: `DB Explorer v${latestVersion}`,
        releaseNotes: update.body?.trim() ?? '',
        releaseUrl: `${GITHUB_RELEASES_URL}/tag/v${encodeURIComponent(latestVersion)}`,
        canAutoUpdate: true,
        nativeUpdate: update,
      };
    } catch {
      // If the signed updater manifest isn't available for this platform/release,
      // fall back to checking GitHub Releases directly so the user gets a release link.
      return checkGitHubLatestRelease(normalizedCurrent, fetchFn);
    }
  }

  return checkGitHubLatestRelease(normalizedCurrent, fetchFn);
}

/**
 * Installs a native Tauri update with unsaved SQL work protection, download progress
 * reporting, and automatic relaunch.
 */
export async function installNativeUpdate(
  update: NativeUpdateHandle,
  options?: {
    setStatus?: (msg: string) => void;
    onProgress?: (progress: UpdateDownloadProgress) => void;
    skipConfirmationWhenClean?: boolean;
  }
): Promise<InstallUpdateOutcome> {
  if (updateInFlight) {
    return { status: 'busy', message: 'An update is already in progress.' };
  }

  const setStatus = options?.setStatus ?? (() => {});
  const onProgress = options?.onProgress;

  updateInFlight = true;
  try {
    const beforeState = useWorkspaceStore.getState();
    const unsavedBefore = collectUnsavedWork(beforeState);
    const unsavedFingerprintBefore = fingerprintUnsaved(unsavedBefore);

    let confirmed = true;
    if (unsavedBefore.length > 0) {
      const list = formatUnsavedList(unsavedBefore, beforeState.activeProjectId);
      confirmed = await confirmDialog({
        title: `Unsaved SQL — Update Available (${update.version})`,
        message:
          `Installing DB Explorer ${update.version} will restart the application (and exits immediately during Windows installation), discarding ${unsavedBefore.length} unsaved SQL tab${unsavedBefore.length === 1 ? '' : 's'}:\n\n` +
          `${list}\n\n` +
          `Save your SQL tabs first, or explicitly discard them to install now.`,
        confirmLabel: 'Discard Unsaved Work & Install',
        cancelLabel: 'Cancel (Keep Editing)',
        destructive: true,
      });
    } else if (!options?.skipConfirmationWhenClean) {
      confirmed = await confirmDialog({
        title: `Update Available (${update.version})`,
        message: `A new version of DB Explorer (${update.version}) is available.${update.body ? `\n\n${update.body}` : ''}\n\nDownload and install now?`,
        confirmLabel: 'Install & Restart',
      });
    }

    if (!confirmed) {
      const message =
        unsavedBefore.length > 0
          ? `Update ${update.version} postponed — save your unsaved SQL tabs first.`
          : `Update ${update.version} skipped.`;
      setStatus(message);
      return { status: 'cancelled', message };
    }

    // Re-check right before downloadAndInstall() so edits made while the dialog was open are never lost
    const afterState = useWorkspaceStore.getState();
    const unsavedAfter = collectUnsavedWork(afterState);
    if (
      unsavedAfter.length > 0 &&
      fingerprintUnsaved(unsavedAfter) !== unsavedFingerprintBefore
    ) {
      const message = `Update ${update.version} blocked — new unsaved SQL changes detected. Save your work and try again.`;
      setStatus(message);
      return { status: 'blocked', message };
    }

    setStatus(`Downloading DB Explorer ${update.version}…`);
    let downloadedBytes = 0;
    let totalBytes: number | null = null;
    onProgress?.({ phase: 'starting', downloadedBytes: 0, totalBytes: null, percent: null });

    const handleDownloadEvent = (event: NativeUpdateDownloadEvent) => {
      if (event.event === 'Started') {
        totalBytes = typeof event.data?.contentLength === 'number' ? event.data.contentLength : null;
        onProgress?.({ phase: 'downloading', downloadedBytes: 0, totalBytes, percent: totalBytes ? 0 : null });
      } else if (event.event === 'Progress') {
        downloadedBytes += event.data?.chunkLength ?? 0;
        const percent = totalBytes && totalBytes > 0
          ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
          : null;
        onProgress?.({ phase: 'downloading', downloadedBytes, totalBytes, percent });
      } else if (event.event === 'Finished') {
        onProgress?.({ phase: 'downloading', downloadedBytes, totalBytes, percent: 100 });
      }
    };

    if (typeof update.download === 'function' && typeof update.install === 'function') {
      await update.download(handleDownloadEvent);

      // Re-check immediately before install() because Help can be closed while downloading
      // and users may edit SQL tabs during the download. On Windows, install() can exit the app.
      const beforeInstallState = useWorkspaceStore.getState();
      const unsavedBeforeInstall = collectUnsavedWork(beforeInstallState);
      if (
        unsavedBeforeInstall.length > 0 &&
        fingerprintUnsaved(unsavedBeforeInstall) !== unsavedFingerprintBefore
      ) {
        const message = `Update ${update.version} blocked — new unsaved SQL changes detected during download. Save your work and try again.`;
        setStatus(message);
        return { status: 'blocked', message };
      }

      onProgress?.({ phase: 'installing', downloadedBytes, totalBytes, percent: 100 });
      setStatus(`Installing DB Explorer ${update.version}…`);
      await update.install();
    } else if (typeof update.downloadAndInstall === 'function') {
      await update.downloadAndInstall((event) => {
        handleDownloadEvent(event);
        if (event.event === 'Finished') {
          onProgress?.({ phase: 'installing', downloadedBytes, totalBytes, percent: 100 });
          setStatus(`Installing DB Explorer ${update.version}…`);
        }
      });
    } else {
      throw new Error('Updater handle does not support downloading and installing updates.');
    }

    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
    return { status: 'installed' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const message = `Update failed: ${msg}`;
    setStatus(message);
    return { status: 'error', message };
  } finally {
    updateInFlight = false;
  }
}

export async function checkForAppUpdate(
  setStatus: (msg: string) => void,
  currentVersion: string = sourceVersion
): Promise<void> {
  if (updateInFlight) {
    return;
  }

  setStatus('Checking for updates…');
  const result = await checkForUpdates(currentVersion);

  if (result.status === 'up-to-date') {
    setStatus(`DB Explorer v${result.currentVersion} is up to date.`);
    return;
  }

  if (result.status === 'no-releases') {
    setStatus('No published releases found on GitHub yet.');
    return;
  }

  if (result.status === 'error') {
    setStatus(`Update check skipped: ${result.message}`);
    return;
  }

  if (result.canAutoUpdate && result.nativeUpdate) {
    await installNativeUpdate(result.nativeUpdate, { setStatus });
    return;
  }

  // Fallback for platforms/builds without native auto-updater: offer to open GitHub Releases
  const openRelease = await confirmDialog({
    title: `Update Available (v${result.latestVersion})`,
    message:
      `DB Explorer v${result.latestVersion} is available (you have v${result.currentVersion}).` +
      (result.releaseNotes ? `\n\n${result.releaseNotes}` : '') +
      `\n\nAuto-update is not available for this build/platform. Open the GitHub Releases page to download it?`,
    confirmLabel: 'Open Release Page',
    cancelLabel: 'Later',
  });

  if (openRelease) {
    try {
      await openExternalUrl(result.releaseUrl);
      setStatus(`Opened release v${result.latestVersion} on GitHub.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus(`Could not open release page: ${msg}`);
    }
  } else {
    setStatus(`Update v${result.latestVersion} available on GitHub Releases.`);
  }
}
