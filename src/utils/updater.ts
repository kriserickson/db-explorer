import { confirmDialog } from '../store/useDialogStore';
import { isTauriRuntime } from './nativeDialogs';

export async function checkForAppUpdate(setStatus: (msg: string) => void): Promise<void> {
  if (!isTauriRuntime()) {
    setStatus('Auto-updater is only available in packaged Tauri desktop builds.');
    return;
  }

  setStatus('Checking for updates…');
  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    const update = await check();
    if (!update) {
      setStatus('DB Explorer is up to date.');
      return;
    }

    const ok = await confirmDialog({
      title: `Update Available (${update.version})`,
      message: `A new version of DB Explorer (${update.version}) is available.${update.body ? `\n\n${update.body}` : ''}\n\nDownload and install now?`,
      confirmLabel: 'Install & Restart',
    });
    if (!ok) {
      setStatus(`Update ${update.version} skipped.`);
      return;
    }

    setStatus(`Downloading DB Explorer ${update.version}…`);
    await update.downloadAndInstall();
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setStatus(`Update check skipped: ${msg}`);
  }
}
