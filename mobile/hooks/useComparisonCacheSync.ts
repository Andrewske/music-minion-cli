/**
 * After offline comparisons drain (reconnect), invalidate the comparison
 * screens' React Query caches so online views show the server's ratings.
 * Mounted once in app/_layout.tsx.
 */
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { settledComparisonPlaylists } from '../features/comparison/offlineComparison';
import { useOutboxStore } from '../stores/offlineStores';

/** Every query whose data includes comparison results or playlist ratings. */
export const COMPARISON_QUERY_ROOTS: readonly string[] = ['playlists', 'comparisons'];

export function useComparisonCacheSync(): void {
  const queryClient = useQueryClient();
  useEffect(() => useOutboxStore.subscribe((next, prev) => {
    if (settledComparisonPlaylists(prev.log, next.log).length === 0) return;
    for (const root of COMPARISON_QUERY_ROOTS) void queryClient.invalidateQueries({ queryKey: [root] });
  }), [queryClient]);
}
