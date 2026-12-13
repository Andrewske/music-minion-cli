import { useEffect, useRef } from 'react';

export interface SetShortcutActions {
  toggle: () => void;
  back: () => void;
  skip: (direction: 1 | -1) => void;
  focusSearch: () => void;
}

/** Space toggles the recording, Esc returns from a preview, ←/→ skip, / focuses search. */
export function shortcutFor(key: string, actions: SetShortcutActions): (() => void) | null {
  const map: Record<string, () => void> = {
    ' ': actions.toggle,
    Escape: actions.back,
    ArrowLeft: () => actions.skip(-1),
    ArrowRight: () => actions.skip(1),
    '/': actions.focusSearch,
  };
  return map[key] ?? null;
}

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);

/**
 * Global keydown handler while the set rebuild page is mounted. Esc still works
 * from the search box. Runs in the capture phase and stops propagation for the
 * keys it handles, so PlayerBar's Space/arrow shortcuts never also drive the
 * global player.
 */
export function useSetShortcuts(actions: SetShortcutActions): void {
  const latest = useRef(actions);
  useEffect(() => {
    latest.current = actions;
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTyping(event.target) && event.key !== 'Escape') return;
      const run = shortcutFor(event.key, latest.current);
      if (!run) return;
      event.preventDefault();
      event.stopPropagation();
      run();
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, []);
}
