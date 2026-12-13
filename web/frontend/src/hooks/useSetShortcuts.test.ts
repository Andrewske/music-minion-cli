import { describe, expect, it, vi } from 'vitest';
import { shortcutFor, type SetShortcutActions } from './useSetShortcuts';

function actions(): SetShortcutActions {
  return { toggle: vi.fn(), back: vi.fn(), skip: vi.fn(), focusSearch: vi.fn() };
}

describe('set rebuild shortcuts', () => {
  it('maps keys to actions', () => {
    const a = actions();
    shortcutFor(' ', a)?.();
    shortcutFor('Escape', a)?.();
    shortcutFor('ArrowLeft', a)?.();
    shortcutFor('/', a)?.();
    expect(a.toggle).toHaveBeenCalledOnce();
    expect(a.back).toHaveBeenCalledOnce();
    expect(a.skip).toHaveBeenCalledWith(-1);
    expect(a.focusSearch).toHaveBeenCalledOnce();
    expect(shortcutFor('q', a)).toBeNull();
  });
});
