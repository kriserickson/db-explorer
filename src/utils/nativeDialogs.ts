export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function pickDirectory(title = 'Select Folder'): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({ directory: true, multiple: false, title });
  return typeof selected === 'string' ? selected : null;
}

export async function pickSaveFile(
  title: string,
  defaultPath: string,
  filters: { name: string; extensions: string[] }[]
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const { save } = await import('@tauri-apps/plugin-dialog');
  return await save({ title, defaultPath, filters });
}

export async function pickFile(
  title = 'Select File',
  filters?: { name: string; extensions: string[] }[]
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({ directory: false, multiple: false, title, filters });
  return typeof selected === 'string' ? selected : null;
}
