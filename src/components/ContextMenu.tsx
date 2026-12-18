import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';

export interface MenuItem {
  label: string;
  separator?: boolean;
  shortcut?: string;
  checked?: boolean;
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

const menuClass = 'fixed z-[80] max-h-[calc(100vh-8px)] w-64 max-w-[calc(100vw-8px)] overflow-auto rounded-md border border-zinc-700 bg-zinc-900 py-1 shadow-xl';

function enabledButtons(menu: HTMLElement) {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
}

export function ContextMenu({ anchor, items, close }: { anchor: MenuAnchor; items: MenuItem[]; close: () => void }) {
  const group = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const flyout = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<number>(undefined);
  const flyoutId = useId();
  const [open, setOpen] = useState<{ anchor: MenuAnchor; label: string; focus: boolean } | null>(null);
  const active = open?.anchor === anchor ? open : null;
  const submenu = items.find((item) => item.label === active?.label && item.children);

  useLayoutEffect(() => {
    const element = group.current!;
    const dismiss = (event: PointerEvent) => {
      if (!element.contains(event.target as Node)) close();
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [close]);

  useLayoutEffect(() => {
    const element = menu.current!;
    const place = () => {
      element.style.left = `${Math.max(4, Math.min(anchor.x, window.innerWidth - element.offsetWidth - 4))}px`;
      element.style.top = `${Math.max(4, Math.min(anchor.y, window.innerHeight - element.offsetHeight - 4))}px`;

      const child = flyout.current;
      const trigger = element.querySelector('[aria-expanded="true"]');
      if (!child || !trigger) return;

      const parent = element.getBoundingClientRect();
      const rightSpace = window.innerWidth - parent.right - 4;
      const leftSpace = parent.left - 4;
      const opensLeft = child.offsetWidth > rightSpace && leftSpace > rightSpace;
      const left = opensLeft ? parent.left - child.offsetWidth : parent.right;
      const top = trigger.getBoundingClientRect().top - child.clientTop - 4;
      child.style.left = `${Math.max(4, Math.min(left, window.innerWidth - child.offsetWidth - 4))}px`;
      child.style.top = `${Math.max(4, Math.min(top, window.innerHeight - child.offsetHeight - 4))}px`;
      child.dataset.side = opensLeft ? 'left' : 'right';
    };
    place();
    window.addEventListener('resize', place);
    element.addEventListener('scroll', place);
    return () => {
      window.removeEventListener('resize', place);
      element.removeEventListener('scroll', place);
    };
  }, [anchor, submenu?.label]);

  useLayoutEffect(() => {
    enabledButtons(menu.current!)[0]?.focus({ preventScroll: true });
    return () => window.clearTimeout(hoverTimer.current);
  }, [anchor]);

  useLayoutEffect(() => {
    if (active?.focus && flyout.current) enabledButtons(flyout.current)[0]?.focus();
  }, [active]);

  const dismissToAnchor = () => {
    close();
    anchor.element.focus({ preventScroll: true });
  };

  const closeSubmenu = () => {
    window.clearTimeout(hoverTimer.current);
    if (flyout.current?.contains(document.activeElement)) {
      menu.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')?.focus({ preventScroll: true });
    }
    setOpen(null);
  };

  const scheduleSubmenuClose = () => {
    if (!submenu) return;
    window.clearTimeout(hoverTimer.current);
    // Give the pointer time to cross to a submenu item on a diagonal.
    hoverTimer.current = window.setTimeout(closeSubmenu, 180);
  };

  const openSubmenu = (label: string, focus: boolean) => {
    window.clearTimeout(hoverTimer.current);
    setOpen((current) => !focus && current?.anchor === anchor && current.label === label
      ? current : { anchor, label, focus });
  };

  const navigate = (event: KeyboardEvent<HTMLDivElement>, inSubmenu: boolean) => {
    if (event.key === 'Tab' || (event.key === 'Escape' && !inSubmenu)) {
      event.preventDefault();
      event.stopPropagation();
      dismissToAnchor();
    } else if (inSubmenu && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
      event.preventDefault();
      event.stopPropagation();
      closeSubmenu();
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      if (!inSubmenu) closeSubmenu();
      const buttons = enabledButtons(event.currentTarget);
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
  };

  const renderItem = (item: MenuItem, inSubmenu = false) => {
    if (item.separator) return <div key={item.label} role="separator" className="my-1 border-t border-zinc-800" />;
    const hasSubmenu = !inSubmenu && Boolean(item.children);
    const expanded = hasSubmenu && submenu?.label === item.label;
    return (
      <button key={item.label} role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} type="button"
        aria-checked={item.checked}
        aria-haspopup={hasSubmenu ? 'menu' : undefined}
        aria-expanded={hasSubmenu ? expanded : undefined}
        aria-controls={expanded ? flyoutId : undefined}
        disabled={Boolean(item.disabledReason)} title={item.disabledReason}
        onPointerEnter={!inSubmenu ? (event) => {
          if (event.pointerType === 'touch') return;
          if (hasSubmenu && !item.disabledReason) openSubmenu(item.label, false);
          else scheduleSubmenuClose();
        } : undefined}
        onKeyDown={hasSubmenu ? (event) => {
          if (event.key !== 'ArrowRight') return;
          event.preventDefault();
          openSubmenu(item.label, true);
        } : undefined}
        onClick={() => {
          if (hasSubmenu) openSubmenu(item.label, true);
          else {
            dismissToAnchor();
            item.action?.();
          }
        }}
        className={`flex w-full items-center justify-between px-3 py-1.5 text-left text-xs outline-none disabled:opacity-45 ${
          item.destructive ? 'text-red-400 enabled:hover:bg-red-600 enabled:hover:text-white focus-visible:bg-red-600 focus-visible:text-white'
            : 'text-zinc-200 enabled:hover:bg-sky-600 enabled:hover:text-white focus-visible:bg-sky-600 focus-visible:text-white aria-expanded:bg-sky-600 aria-expanded:text-white'
        }`}>
        <span className="truncate">
          {item.checked !== undefined && <span aria-hidden="true" className="inline-block w-4">{item.checked ? '✓' : ''}</span>}
          {item.label}
        </span>
        {item.shortcut && <span className="ml-2 shrink-0 whitespace-nowrap text-[10px] text-zinc-500">{item.shortcut}</span>}
        {hasSubmenu && <span aria-hidden="true">›</span>}
      </button>
    );
  };

  return createPortal(
    <div ref={group} onContextMenu={(event) => event.preventDefault()}
      onPointerLeave={(event) => {
        if (event.pointerType !== 'touch' && !flyout.current?.contains(document.activeElement)) scheduleSubmenuClose();
      }}>
      <div ref={menu} role="menu" aria-label="Context menu" className={menuClass}
        onKeyDown={(event) => navigate(event, false)}>
        {items.map((item) => renderItem(item))}
      </div>
      {submenu && (
        <div key={submenu.label} ref={flyout} id={flyoutId} role="menu" aria-label={submenu.label}
          className={`${menuClass} context-menu-flyout`}
          onPointerEnter={() => window.clearTimeout(hoverTimer.current)}
          onKeyDown={(event) => navigate(event, true)}>
          {submenu.children?.map((item) => renderItem(item, true))}
        </div>
      )}
    </div>,
    document.body,
  );
}
