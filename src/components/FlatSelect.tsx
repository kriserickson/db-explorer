import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface FlatSelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

interface FlatSelectProps {
  value: string;
  onChange: (value: string) => void;
  options: FlatSelectOption[];
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  buttonClassName?: string;
  size?: 'xs' | 'sm' | 'md';
  title?: string;
  ariaLabel?: string;
}

export function FlatSelect({
  value,
  onChange,
  options,
  placeholder = 'Select…',
  disabled = false,
  className = '',
  buttonClassName = '',
  size = 'md',
  title,
  ariaLabel,
}: FlatSelectProps) {
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [menuRect, setMenuRect] = useState<{ top: number; left: number; width: number; openUp: boolean } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selectedOption = options.find((o) => o.value === value);

  const updateMenuPosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const estimatedHeight = Math.min(240, options.length * 32 + 12);
    const openUp = spaceBelow < estimatedHeight && rect.top > estimatedHeight;
    setMenuRect({
      top: openUp ? rect.top - 4 : rect.bottom + 4,
      left: rect.left,
      width: Math.max(rect.width, 160),
      openUp,
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
    const currentIdx = options.findIndex((o) => o.value === value && !o.disabled);
    setHighlightedIndex(currentIdx >= 0 ? currentIdx : 0);
  }, [open, options.length]);

  useEffect(() => {
    if (!open) return;

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onResizeOrScroll = () => updateMenuPosition();

    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
    };
  }, [open]);

  const sizeClasses =
    size === 'xs'
      ? 'px-2 py-0.5 text-[11px] min-h-6'
      : size === 'sm'
        ? 'px-2 py-1 text-xs min-h-7'
        : 'px-2.5 py-1.5 text-xs min-h-8';

  const selectValue = (nextValue: string) => {
    onChange(nextValue);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        setOpen(false);
      }
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        const opt = options[highlightedIndex];
        if (opt && !opt.disabled) selectValue(opt.value);
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        setHighlightedIndex((i) => {
          for (let step = 1; step <= options.length; step++) {
            const next = (i + step) % options.length;
            if (!options[next]?.disabled) return next;
          }
          return i;
        });
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        setHighlightedIndex((i) => {
          for (let step = 1; step <= options.length; step++) {
            const next = (i - step + options.length) % options.length;
            if (!options[next]?.disabled) return next;
          }
          return i;
        });
      }
    }
  };

  return (
    <div className={`relative ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => !disabled && setOpen((v) => !v)}
        onKeyDown={handleKeyDown}
        className={`flex w-full items-center justify-between gap-2 rounded-md border border-zinc-700/80 bg-zinc-900 text-left text-zinc-100 transition-colors outline-none hover:border-zinc-600 focus:border-sky-500 disabled:cursor-not-allowed disabled:opacity-50 ${sizeClasses} ${buttonClassName}`}
      >
        <span className={`truncate ${selectedOption ? '' : 'text-zinc-500'}`}>
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-zinc-400 transition-transform duration-150 ${open ? 'rotate-180 text-zinc-200' : ''}`}
        />
      </button>

      {open &&
        menuRect &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            style={{
              position: 'fixed',
              top: menuRect.top,
              left: Math.min(menuRect.left, Math.max(8, window.innerWidth - menuRect.width - 8)),
              width: menuRect.width,
              transform: menuRect.openUp ? 'translateY(-100%)' : undefined,
            }}
            className="z-[200] max-h-60 overflow-y-auto rounded-md border border-zinc-700/90 bg-zinc-900 py-1 shadow-2xl"
          >
            {options.length === 0 ? (
              <div className="px-2.5 py-2 text-[11px] text-zinc-500">No options</div>
            ) : (
              options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === highlightedIndex;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    disabled={opt.disabled}
                    onMouseEnter={() => setHighlightedIndex(idx)}
                    onClick={() => !opt.disabled && selectValue(opt.value)}
                    className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                      isSelected
                        ? 'bg-sky-500/15 text-sky-300'
                        : isHighlighted
                          ? 'bg-zinc-800 text-zinc-100'
                          : 'text-zinc-300 hover:bg-zinc-800/80'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate">{opt.label}</div>
                      {opt.description && <div className="truncate text-[10px] text-zinc-500">{opt.description}</div>}
                    </div>
                    {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-sky-400" />}
                  </button>
                );
              })
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
