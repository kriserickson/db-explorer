import { useCallback, useEffect, useRef, useState } from 'react';
import { HelpGuide } from './HelpGuide';
import { HelpCircle, RefreshCw, X } from 'lucide-react';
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
  const { helpDialog, closeHelpModal } = useWorkspaceStore();
  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (helpDialog && !wasOpenRef.current) {
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      wasOpenRef.current = true;
      const initialFocus = helpDialog === 'help'
        ? '[aria-label="Search help"]'
        : '[aria-label="Close updates"]';
      dialogRef.current?.querySelector<HTMLElement>(initialFocus)?.focus();
    } else if (!helpDialog && wasOpenRef.current) {
      wasOpenRef.current = false;
      returnFocusRef.current?.focus();
      returnFocusRef.current = null;
    }
  }, [helpDialog]);
  // Listen for Escape in the host window
  useEffect(() => {
    if (!helpDialog) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !useDialogStore.getState().active) {
        closeHelpModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [helpDialog, closeHelpModal]);

  if (!helpDialog) return null;
  const updates = helpDialog === 'updates';
  const title = updates ? 'DB Explorer Updates' : 'DB Explorer Help';
  const Icon = updates ? RefreshCw : HelpCircle;
  const size = updates ? 'h-[min(460px,88vh)] w-[min(660px,94vw)]' : 'h-[min(690px,90vh)] w-[min(940px,94vw)]';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onKeyDown={(event) => {
        if (event.key !== 'Tab') return;
        const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])'
        );
        if (!focusable?.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeHelpModal();
      }}
    >
      <div ref={dialogRef} className={size + " flex flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-950 shadow-2xl"}>
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800 bg-zinc-900/90 px-4 py-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-zinc-100">
            <Icon className="h-4 w-4 text-sky-400" />
            <span>{title}</span>
          </div>
          <button
            type="button"
            onClick={closeHelpModal}
            className="rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
            aria-label={updates ? "Close updates" : "Close help"}
            title="Close (Esc)"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {updates ? <UpdatesFrame appVersion={appVersion} /> : <HelpGuide />}
      </div>
    </div>
  );
}

function UpdatesFrame({ appVersion }: HelpModalProps) {
  const { colorTheme, setStatusMessage, closeHelpModal } = useWorkspaceStore();
  const colorMode = useColorMode();

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const pendingNativeUpdateRef = useRef<NativeUpdateHandle | null>(null);
  const autoCheckedForOpenRef = useRef(false);
  const [updaterAvailable, setUpdaterAvailable] = useState(false);
  const baseUrl = (import.meta as ImportMeta & { env: { BASE_URL: string } }).env.BASE_URL;
  const [iframeSrc] = useState(() =>
    `${baseUrl}updates.html?mode=${encodeURIComponent(colorMode)}&theme=${encodeURIComponent(
      colorTheme
    )}&version=${encodeURIComponent(appVersion)}`
  );

  useEffect(() => {
    let active = true;
    void isAppUpdaterAvailable().then((avail) => {
      if (active) setUpdaterAvailable(avail);
    });
    return () => {
      active = false;
    };
  }, []);

  const postToUpdates = useCallback((payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(payload, window.location.origin);
  }, []);

  const sendInit = useCallback(
    (allowAutoCheck: boolean) => {
      const shouldAutoCheck = allowAutoCheck && !autoCheckedForOpenRef.current;
      if (shouldAutoCheck) {
        autoCheckedForOpenRef.current = true;
      }
      postToUpdates({
        type: 'updates:init',
        mode: colorMode,
        theme: colorTheme,
        version: appVersion,
        updaterAvailable,
        autoCheck: shouldAutoCheck,
      });
    },
    [appVersion, colorMode, colorTheme, postToUpdates, updaterAvailable]
  );

  // Keep theme/version/updater capability synced while open
  useEffect(() => {
    sendInit(false);
  }, [sendInit]);

  // Bridge messages from /updates.html iframe
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;

      const data = event.data as { type?: string; url?: string } | null;
      if (!data || typeof data.type !== 'string') return;

      if (data.type === 'updates:ready') {
        sendInit(true);
        return;
      }

      if (data.type === 'updates:close') {
        if (!useDialogStore.getState().active) {
          closeHelpModal();
        }
        return;
      }

      if (data.type === 'updates:open-url' && typeof data.url === 'string') {
        void openExternalUrl(data.url).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          setStatusMessage(`Could not open URL: ${msg}`);
        });
        return;
      }

      if (data.type === 'updates:check-updates') {
        void checkForUpdates(appVersion).then((result) => {
          if (event.source !== iframeRef.current?.contentWindow) return;
          pendingNativeUpdateRef.current =
            result.status === 'update-available' && result.nativeUpdate ? result.nativeUpdate : null;

          // Strip non-cloneable nativeUpdate function handle before postMessage
          const { nativeUpdate: _omitted, ...serializable } =
            result.status === 'update-available' ? result : { ...result, nativeUpdate: undefined };
          void _omitted;

          postToUpdates({ type: 'updates:update-result', result: serializable });
        });
        return;
      }

      if (data.type === 'updates:install-update') {
        const handle = pendingNativeUpdateRef.current;
        if (!handle) {
          postToUpdates({
            type: 'updates:install-outcome',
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
            postToUpdates({ type: 'updates:install-progress', progress });
          },
        }).then((outcome) => {
          postToUpdates({ type: 'updates:install-outcome', outcome });
        });
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [appVersion, closeHelpModal, postToUpdates, sendInit, setStatusMessage]);

  return (
    <iframe
      ref={iframeRef}
      src={iframeSrc}
      title="Update details"
      className="min-h-0 w-full flex-1 border-0 bg-zinc-950"
    />
  );
}
