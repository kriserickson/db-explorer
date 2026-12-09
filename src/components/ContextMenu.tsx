
import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface MenuItem {
  label: string;
  action?: () => void;
  children?: MenuItem[];
  disabledReason?: string;
  destructive?: boolean;
}

export interface MenuAnchor {
  x: number;
  y: number;
  element: HTMLElement;
}

export function ContextMenu({ anchor, items, close }: { anchor: MenuAnchor; items: MenuItem[]; close: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  const [submenuLabel, setSubmenuLabel] = useState<string | null>(null);
  const submenu = items.find((item) => item.label === submenuLabel && item.children);

  useLayoutEffect(() => {
    const element = menu.current!;
    const place = () => {
      const { offsetWidth, offsetHeight } = element;
      element.style.left = `${Math.max(4, Math.min(anchor.x, window.innerWidth - offsetWidth - 4))}px`;
      element.style.top = `${Math.max(4, Math.min(anchor.y, window.innerHeight - offsetHeight - 4))}px`;
    };
    const dismiss = (event: PointerEvent) => {
      if (!element.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', place);
    place();
    (element.querySelector<HTMLButtonElement>('button[data-label]:not(:disabled)') ??
      element.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus();
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('resize', place);
    };
  }, [anchor, close, submenu?.label]);

  const dismissToAnchor = () => {
    close();
    anchor.element.focus({ preventScroll: true });
  };

  return createPortal(
    <div ref={menu} role="menu" aria-label={submenu?.label ?? 'Context menu'}
      className="fixed z-[80] max-h-[calc(100vh-8px)] w-56 overflow-auto rounded-md border border-zinc-700 bg-zinc-900 py-1 shadow-xl"
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.key === 'Escape' || event.key === 'Tab') {
          event.preventDefault();
          event.stopPropagation();
          dismissToAnchor();
        } else if (event.key === 'ArrowLeft' && submenu) {
          event.preventDefault();
          setSubmenuLabel(null);
        } else if (event.key === 'ArrowRight') {
          const active = document.activeElement;
          const entry = items.find((item) => item.label === active?.getAttribute('data-label'));
          if (entry?.children) setSubmenuLabel(entry.label);
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const buttons = Array.from(menu.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
          buttons[next]?.focus();
        }
      }}>
      {submenu && (
        <button role="menuitem" type="button" onClick={() => setSubmenuLabel(null)}
          className="w-full border-b border-zinc-800 px-3 py-1.5 text-left text-xs text-zinc-400 hover:bg-zinc-800">
          ‹ {submenu.label}
        </button>
      )}
      {(submenu?.children ?? items).map((item) => (
        <button key={item.label} role="menuitem" type="button" data-label={item.label} aria-haspopup={item.children ? 'menu' : undefined}
          disabled={Boolean(item.disabledReason)} title={item.disabledReason}
          onClick={() => {
            if (item.children) setSubmenuLabel(item.label);
            else {
              dismissToAnchor();
              item.action?.();
            }
          }}
          className={`flex w-full items-center justify-between px-3 py-1.5 text-left text-xs outline-none disabled:opacity-45 ${
            item.destructive ? 'text-red-400 enabled:hover:bg-red-600 enabled:hover:text-white focus-visible:bg-red-600 focus-visible:text-white'
              : 'text-zinc-200 enabled:hover:bg-sky-600 enabled:hover:text-white focus-visible:bg-sky-600 focus-visible:text-white'
          }`}>
          <span>{item.label}</span>
          {item.children && <span aria-hidden="true">›</span>}
        </button>
      ))}
    </div>,
    document.body,
  );
}