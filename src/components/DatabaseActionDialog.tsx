
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

export const actionButton = 'rounded bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-700 disabled:opacity-40';
export const secondaryButton = 'rounded border border-zinc-700 px-3 py-1.5 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40';

export function DatabaseActionDialog({ id, title, close, busy, children, actions }: {
  id: string;
  title: string;
  close: () => void;
  busy?: boolean;
  children: ReactNode;
  actions: ReactNode;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <section role="dialog" aria-modal="true" aria-labelledby={id} aria-busy={busy}
        onKeyDown={(event) => { if (event.key === 'Escape' && !busy) close(); }}
        className="flex max-h-[88vh] w-full max-w-4xl flex-col rounded-lg border border-zinc-700 bg-zinc-950 text-xs text-zinc-100 shadow-2xl">
        <header className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <h2 id={id} className="text-sm font-semibold">{title}</h2>
          <button type="button" autoFocus aria-label="Close dialog" disabled={busy} onClick={close}
            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 disabled:opacity-40">
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4">{children}</div>
        <footer className="flex flex-wrap justify-end gap-2 border-t border-zinc-800 px-4 py-3">{actions}</footer>
      </section>
    </div>
  );
}
