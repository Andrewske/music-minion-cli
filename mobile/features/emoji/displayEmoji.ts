/**
 * Emoji ids are either a Unicode emoji or a custom emoji's UUID (an uploaded
 * image). The app has no custom-emoji renderer, so a UUID must never reach a
 * <Text>: it showed up as a raw id next to queue rows.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isCustomEmojiId = (id: string): boolean => UUID.test(id.trim());

/** The id as text, or null when it is a custom emoji (or blank). */
export const textEmoji = (id: string | null | undefined): string | null => {
  const trimmed = id?.trim();
  return trimmed && !isCustomEmojiId(trimmed) ? trimmed : null;
};

/** First Unicode emoji of a track's emojis, skipping custom ones. */
export const firstTextEmoji = (ids: readonly string[] | null | undefined): string | null => {
  for (const id of ids ?? []) {
    const text = textEmoji(id);
    if (text) return text;
  }
  return null;
};
