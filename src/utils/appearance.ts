import { useSyncExternalStore } from 'react';
import { useWorkspaceStore } from '../store/useWorkspaceStore';

export type AppearanceMode = 'system' | 'light' | 'dark';
export type ColorTheme = 'blue' | 'teal' | 'violet';

const darkModeQuery = '(prefers-color-scheme: dark)';

function subscribeToSystemMode(onChange: () => void) {
  const query = window.matchMedia(darkModeQuery);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

export function useColorMode() {
  const mode = useWorkspaceStore((state) => state.appearanceMode);
  const systemDark = useSyncExternalStore(
    subscribeToSystemMode,
    () => window.matchMedia(darkModeQuery).matches,
    () => true
  );
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
}
