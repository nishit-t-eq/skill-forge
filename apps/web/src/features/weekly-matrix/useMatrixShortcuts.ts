import { useEffect, useRef } from 'react';

export interface MatrixShortcutHandlers {
  /** The week or month before, and after. */
  onPrev: () => void;
  onNext: () => void;
  onToday: () => void;
  onFocusSearch: () => void;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/** ←/→ change the week or month, T jumps to the current one, / focuses search. Ignored while typing or when disabled. */
export function useMatrixShortcuts(handlers: MatrixShortcutHandlers, enabled: boolean): void {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || isTypingTarget(e.target)) return;
      const h = ref.current;
      if (e.key === 'ArrowLeft') h.onPrev();
      else if (e.key === 'ArrowRight') h.onNext();
      else if (e.key === 't' || e.key === 'T') h.onToday();
      else if (e.key === '/') h.onFocusSearch();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled]);
}
