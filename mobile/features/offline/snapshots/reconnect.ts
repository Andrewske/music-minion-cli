/**
 * Reconnect order: drain the outbox, then refresh the prepared snapshots, so
 * the fetched copies already show this phone's writes. (A write still in
 * flight after the drain makes the snapshot writer keep its old copy:
 * appliedJournal.judgeFetch.)
 */
export const drainThenRefresh = async (
  drain: () => Promise<unknown>,
  refreshers: readonly (() => Promise<void>)[],
): Promise<void> => {
  await drain().catch(() => undefined); // a failed drain leaves entries in flight; the writers check for that
  await Promise.all(refreshers.map((refresh) => refresh()));
};
