import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  addSetTrack, getSetCandidates, getSetDetail, removeSetTrack, retimeSetTrack,
  type CandidateFilters, type SetAddResult, type SetCandidate, type SetDetail,
} from '../api/sets';

export function setDetailKey(playlistId: number): readonly ['set', number] {
  return ['set', playlistId] as const;
}

export function setCandidatesKey(
  playlistId: number, filters: CandidateFilters,
): readonly ['set', number, 'candidates', CandidateFilters] {
  return ['set', playlistId, 'candidates', filters] as const;
}

interface TrackAt {
  trackId: number;
  positionMs: number | null;
}

interface UseSetRebuildResult {
  detail: SetDetail | undefined;
  isLoading: boolean;
  error: Error | null;
  add: (input: TrackAt) => Promise<SetAddResult>;
  retime: (input: TrackAt) => void;
  remove: (trackId: number) => void;
  isSaving: boolean;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The set and its entries. Every write returns the fresh set, which replaces
 * the cached one at once; the set is refetched when the write settles anyway,
 * so a slow earlier response landing after a newer one can't leave the list
 * stale. Candidates refetch because membership changed.
 */
export function useSetRebuild(playlistId: number): UseSetRebuildResult {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: setDetailKey(playlistId), queryFn: () => getSetDetail(playlistId), retry: false });
  const onSaved = (detail: SetDetail): void => {
    queryClient.setQueryData(setDetailKey(playlistId), { set: detail.set, entries: detail.entries });
    void queryClient.invalidateQueries({ queryKey: ['set', playlistId, 'candidates'] });
  };
  const onSettled = (): void => {
    void queryClient.invalidateQueries({ queryKey: setDetailKey(playlistId), exact: true });
  };
  const onError = (error: unknown): void => {
    toast.error(`Set update failed: ${errorText(error)}`);
  };
  const addMutation = useMutation({
    mutationFn: ({ trackId, positionMs }: TrackAt) => addSetTrack(playlistId, trackId, positionMs),
    onSuccess: onSaved,
    onError,
    onSettled,
  });
  const retimeMutation = useMutation({
    mutationFn: ({ trackId, positionMs }: TrackAt) => retimeSetTrack(playlistId, trackId, positionMs),
    onSuccess: onSaved,
    onError,
    onSettled,
  });
  const removeMutation = useMutation({
    mutationFn: (trackId: number) => removeSetTrack(playlistId, trackId),
    onSuccess: onSaved,
    onError,
    onSettled,
  });
  return {
    detail: query.data,
    isLoading: query.isLoading,
    error: query.error,
    add: addMutation.mutateAsync,
    retime: retimeMutation.mutate,
    remove: removeMutation.mutate,
    isSaving: addMutation.isPending || retimeMutation.isPending || removeMutation.isPending,
  };
}

/** Candidates for the current filters; the previous list stays up while the next loads. */
export function useSetCandidates(
  playlistId: number, filters: CandidateFilters,
): { candidates: SetCandidate[]; isFetching: boolean } {
  const query = useQuery({
    queryKey: setCandidatesKey(playlistId, filters),
    queryFn: () => getSetCandidates(playlistId, filters),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  return { candidates: query.data ?? [], isFetching: query.isFetching };
}
