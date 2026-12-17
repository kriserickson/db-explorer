import { useCallback, useEffect, useRef, useState } from 'react';
import { HelpCircle, X } from 'lucide-react';
import { useDialogStore } from '../store/useDialogStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useColorMode } from '../utils/appearance';
import {
  checkForUpdates,
  installNativeUpdate,
  isAppUpdaterAvailable,
  openExternalUrl,
  type NativeUpdateHandle,
} from '../utils/updater';

interface HelpModalProps {
  appVersion: string;
}

export function HelpModal({ appVersion }: HelpModalProps) {
  const {
    showHelpModal,
    helpAutoCheckUpdates,
    closeHelpModal,
    colorTheme,
    setStatusMessage,
  } = useWorkspaceStore();
  const colorMode = useColorMode();

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const pendingNativeUpdateRef = useRef<NativeUpdateHandle | null>(null);
  const autoCheckedForOpenRef = useRef(false);
  const [updaterAvailable, setUpdaterAvailable] = useState(false);

  useEffect(() => {
    if (!showHelpModal) {
      pendingNativeUpdateRef.current = null;
      autoCheckedForOpenRef.current = false;
      return;
    }
    let active = true;
    void isAppUpdaterAvailable().then((avail) => {
      if (active) setUpdaterAvailable(avail);
    });
    return () => {
      active = false;
    };
  }, [showHelpModal]);

  const postToHelp = useCallback((payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(payload, window.location.origin);
  }, []);

  const sendInit = useCallback(
    (allowAutoCheck: boolean) => {
      const shouldAutoCheck = allowAutoCheck && helpAutoCheckUpdates && !autoCheckedForOpenRef.current;
      if (shouldAutoCheck) {
        autoCheckedForOpenRef.current = true;
      }
      postToHelp({
        type: 'help:init',
        mode: colorMode,
        theme: colorTheme,
        version: appVersion,
        updaterAvailable,
        autoCheck: shouldAutoCheck,
      });
    },
    [appVersion, colorMode, colorTheme, helpAutoCheckUpdates, postToHelp, updaterAvailable]
  );

  // Keep theme/version/updater capability synced while open
  useEffect(() => {
    if (!showHelpModal) return;
    sendInit(false);
  }, [showHelpModal, sendInit]);

  // Listen for Escape in the host window
  useEffect(() => {
    if (!showHelpModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !useDialogStore.getState().active) {
        closeHelpModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showHelpModal, closeHelpModal]);

  // Bridge messages from /help.html iframe
  useEffect(() => {
    if (!showHelpModal) return;

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (iframeRef.current && event.source !== iframeRef.current.contentWindow) return;

      const data = event.data as { type?: string; url?: string } | null;
      if (!data || typeof data.type !== 'string') return;

      if (data.type === 'help:ready') {
        sendInit(true);
        return;
      }

      if (data.type === 'help:close') {
        if (!useDialogStore.getState().active) {
          closeHelpModal();
        }
        return;
      }

      if (data.type === 'help:open-url' && typeof data.url === 'string') {
        void openExternalUrl(data.url).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          setStatusMessage(`Could not open URL: ${msg}`);
        });
        return;
      }

      if (data.type === 'help:check-updates') {
        void checkForUpdates(appVersion).then((result) => {
          pendingNativeUpdateRef.current =
            result.status === 'update-available' && result.nativeUpdate ? result.nativeUpdate : null;

          // Strip non-cloneable nativeUpdate function handle before postMessage
          const { nativeUpdate: _omitted, ...serializable } =
            result.status === 'update-available' ? result : { ...result, nativeUpdate: undefined };
          void _omitted;

          postToHelp({ type: 'help:update-result', result: serializable });
        });
        return;
      }

      if (data.type === 'help:install-update') {
        const handle = pendingNativeUpdateRef.current;
        if (!handle) {
          postToHelp({
            type: 'help:install-outcome',
            outcome: {
              status: 'error',
              message: 'No downloadable update is loaded. Please check for updates again.',
            },
          });
          return;
        }

        void installNativeUpdate(handle, {
          setStatus: setStatusMessage,
          skipConfirmationWhenClean: true,
          onProgress: (progress) => {
            postToHelp({ type: 'help:install-progress', progress });
          },
        }).then((outcome) => {
          postToHelp({ type: 'help:install-outcome', outcome });
        });
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [appVersion, closeHelpModal, postToHelp, sendInit, setStatusMessage, showHelpModal]);

  if (!showHelpModal) return null;

  const iframeSrc = `/help.html?mode=${encodeURIComponent(colorMode)}&theme=${encodeURIComponent(
    colorTheme
  )}&version=${encodeURIComponent(appVersion)}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="DB Explorer Help"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeHelpModal();
      }}
    >
      <div className="flex h-[min(640px,88vh)] w-[min(820px,94vw)] flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-900/90 px-4 py-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
            <HelpCircle className="h-4 w-4 text-sky-400" />
            <span>Help &amp; Updates</span>
          </div>
          <button
            type="button"
            onClick={closeHelpModal}
            className="rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
            aria-label="Close help"
            title="Close (Esc)"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <iframe
          ref={iframeRef}
          src={iframeSrc}
          title="DB Explorer Help"
          className="min-h-0 w-full flex-1 border-0 bg-zinc-950"
        />
      </div>
    </div>
  );
}
