import { describe, expect, it } from 'vitest';
import { firstTextEmoji, isCustomEmojiId, textEmoji } from './displayEmoji';

const CUSTOM = '5a6f1779-7682-4543-8e9a-291fc7f1e278';

describe('displayEmoji', () => {
  it('recognises custom emoji UUIDs', () => {
    expect(isCustomEmojiId(CUSTOM)).toBe(true);
    expect(isCustomEmojiId('🔥')).toBe(false);
  });

  it('never returns a custom emoji id as text', () => {
    expect(textEmoji(CUSTOM)).toBeNull();
    expect(textEmoji('🔥')).toBe('🔥');
    expect(textEmoji(null)).toBeNull();
    expect(textEmoji('  ')).toBeNull();
  });

  it('picks the first Unicode emoji of a track', () => {
    expect(firstTextEmoji([CUSTOM, '🔥', '💎'])).toBe('🔥');
    expect(firstTextEmoji([CUSTOM])).toBeNull();
    expect(firstTextEmoji(undefined)).toBeNull();
  });
});
