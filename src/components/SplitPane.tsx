import { useCallback, useEffect, useRef, useState } from 'react';

interface SplitHandleProps {
  direction: 'horizontal' | 'vertical';
  onDrag: (deltaPx: number) => void;
  onReset?: () => void;
}

export function SplitHandle({ direction, onDrag, onReset }: SplitHandleProps) {
  const [dragging, setDragging] = useState(false);
  const lastPos = useRef(0);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      lastPos.current = direction === 'horizontal' ? e.clientX : e.clientY;
      setDragging(true);
    },
    [direction]
  );

  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: PointerEvent) => {
      const current = direction === 'horizontal' ? e.clientX : e.clientY;
      const delta = current - lastPos.current;
      if (delta !== 0) {
        lastPos.current = current;
        onDrag(delta);
      }
    };
    const onUp = () => setDragging(false);

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [dragging, direction, onDrag]);

  const isHorizontal = direction === 'horizontal';
  return (
    <div
      onPointerDown={handlePointerDown}
      onDoubleClick={onReset}
      title="Drag to resize · Double-click to reset"
      className={`shrink-0 transition-colors ${
        isHorizontal ? 'w-1 cursor-col-resize' : 'h-1 cursor-row-resize'
      } ${dragging ? 'bg-sky-500' : 'bg-zinc-800 hover:bg-sky-500/70'}`}
    />
  );
}
