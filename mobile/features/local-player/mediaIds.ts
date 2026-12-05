/**
 * RNTP media ids. Server mode keeps today's plain `"<trackId>"`. Local items
 * carry `L|<generation>|<queueIndex>|<trackId>` so every native event names the
 * generation and queue slot it belongs to: stale items are recognisable, and
 * following the native player is idempotent (index comes from the id, never
 * from "+1"), so a transition delivered twice can't double-advance.
 */

export interface LocalItemId {
  readonly generation: number;
  readonly index: number;
  readonly trackId: number;
}

export type ParsedItemId =
  | ({ readonly kind: 'local' } & LocalItemId)
  | { readonly kind: 'server'; readonly trackId: number }
  | { readonly kind: 'unknown' };

const UNKNOWN: ParsedItemId = { kind: 'unknown' };

export const encodeLocalId = (id: LocalItemId): string => `L|${id.generation}|${id.index}|${id.trackId}`;

const toInt = (value: string): number | null => (/^\d+$/.test(value) ? Number(value) : null);

const parseLocal = (mediaId: string): ParsedItemId => {
  const [, gen, index, track] = mediaId.split('|');
  const nums = [gen, index, track].map((v) => toInt(v ?? ''));
  const [generation, idx, trackId] = nums;
  if (generation === null || idx === null || trackId === null || nums.length !== 3) return UNKNOWN;
  return { kind: 'local', generation, index: idx, trackId };
};

export const parseItemId = (mediaId: string | null | undefined): ParsedItemId => {
  if (!mediaId) return UNKNOWN;
  if (mediaId.startsWith('L|')) return parseLocal(mediaId);
  const trackId = toInt(mediaId);
  return trackId === null ? UNKNOWN : { kind: 'server', trackId };
};

/** Track id of any recognised item. */
export const itemTrackId = (parsed: ParsedItemId): number | null =>
  parsed.kind === 'unknown' ? null : parsed.trackId;
