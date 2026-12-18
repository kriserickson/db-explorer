import { useWorkspaceStore, type EditorTab } from '../store/useWorkspaceStore';
import { isTauriRuntime } from './nativeDialogs';

export function resolveTabFullPath(rootPath: string | undefined, tab: EditorTab): string | null {
  if (tab.fileId && tab.relativePath && rootPath) {
    const sep = rootPath.includes('\\') ? '\\' : '/';
    const cleanRoot = rootPath.replace(/[\\/]+$/, '');
    const cleanRel = tab.relativePath.replace(/^[\\/]+/, '').replace(/[\\/]/g, sep);
    return `${cleanRoot}${sep}${cleanRel}`;
  }
  return tab.externalPath ?? null;
}

export function resolveTabRelativePath(tab: EditorTab): string | null {
  return tab.fileId && tab.relativePath ? tab.relativePath : null;
}

async function copyToClipboard(text: string) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Some webviews only support the legacy copy command.
    }
  }
  if (typeof document === 'undefined') return false;
  const previous = document.activeElement;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

export async function performTabPathAction(tab: EditorTab, action: 'copy' | 'relative' | 'reveal') {
  const { activeProjectId, projects, setStatusMessage } = useWorkspaceStore.getState();
  const root = projects.find((project) => project.id === activeProjectId)?.rootPath;
  const path = action === 'relative' ? resolveTabRelativePath(tab) : resolveTabFullPath(root, tab);
  if (!path) {
    setStatusMessage(tab.externalPath ? 'External file is outside the project folder' : 'Save the console first.');
    return;
  }
  if (action === 'reveal') {
    if (!isTauriRuntime()) {
      setStatusMessage('Reveal in File Explorer is available in the desktop app.');
      return;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('reveal_in_file_explorer', { path });
    } catch (error) {
      setStatusMessage(`Could not reveal file: ${error}`);
    }
    return;
  }
  const ok = await copyToClipboard(path);
  const label = action === 'relative' ? 'relative path' : 'path';
  setStatusMessage(ok ? `Copied ${label}: ${path}` : `Could not copy ${label}`);
}
