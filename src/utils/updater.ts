import { confirmDialog } from '../store/useDialogStore';
import { useWorkspaceStore, type EditorTab } from '../store/useWorkspaceStore';
import { isTauriRuntime } from './nativeDialogs';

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

let updateInFlight = false;

export function isUpdateOperationInFlight(): boolean {
  return updateInFlight;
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

export async function checkForAppUpdate(setStatus: (msg: string) => void): Promise<void> {
  if (updateInFlight) {
    return;
  }

  updateInFlight = true;
  try {
    if (!(await isAppUpdaterAvailable())) {
      setStatus('Auto-updater is not configured in this build.');
      return;
    }

    setStatus('Checking for updates…');
    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check();
    if (!update) {
      setStatus('DB Explorer is up to date.');
      return;
    }

    const beforeState = useWorkspaceStore.getState();
    const unsavedBefore = collectUnsavedWork(beforeState);
    const unsavedFingerprintBefore = fingerprintUnsaved(unsavedBefore);

    let confirmed: boolean;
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
    } else {
      confirmed = await confirmDialog({
        title: `Update Available (${update.version})`,
        message: `A new version of DB Explorer (${update.version}) is available.${update.body ? `\n\n${update.body}` : ''}\n\nDownload and install now?`,
        confirmLabel: 'Install & Restart',
      });
    }

    if (!confirmed) {
      setStatus(
        unsavedBefore.length > 0
          ? `Update ${update.version} postponed — save your unsaved SQL tabs first.`
          : `Update ${update.version} skipped.`
      );
      return;
    }

    // Re-check right before downloadAndInstall() so edits made while the dialog was open are never lost
    const afterState = useWorkspaceStore.getState();
    const unsavedAfter = collectUnsavedWork(afterState);
    if (
      unsavedAfter.length > 0 &&
      fingerprintUnsaved(unsavedAfter) !== unsavedFingerprintBefore
    ) {
      setStatus(
        `Update ${update.version} blocked — new unsaved SQL changes detected. Save your work and try again.`
      );
      return;
    }

    setStatus(`Downloading DB Explorer ${update.version}…`);
    await update.downloadAndInstall();
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setStatus(`Update check skipped: ${msg}`);
  } finally {
    updateInFlight = false;
  }
}
