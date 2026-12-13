import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type JSX, type ReactNode } from 'react';
import type { SetDetail } from '../api/sets';
import { setCandidatesKey, useSetRebuild } from './useSetRebuild';

const base: SetDetail = {
  set: {
    id: 7, name: 'BHD03', set_code: 'BHD03', recorded_on: '2021-12-10', emoji_id: null, soundcloud_url: null,
    recording_track_id: 1, recording_title: 'Mix', recording_duration: 3600,
  },
  entries: [],
};
const withEntry: SetDetail = {
  ...base,
  entries: [{ track_id: 9, position: 0, position_ms: 1000, title: 't', artist: 'a', bpm: 140, genre: null, duration: 200, comment_supported: true }],
};

const getSetDetail = vi.fn(() => Promise.resolve(base));
const addSetTrack = vi.fn(() => Promise.resolve({ ...withEntry, inserted: true, comment_written: true }));
const removeSetTrack = vi.fn(() => Promise.resolve(base));

vi.mock('../api/sets', () => ({
  getSetDetail: () => getSetDetail(),
  getSetCandidates: () => Promise.resolve([]),
  addSetTrack: (_p: number, trackId: number, ms: number | null) => addSetTrack(trackId, ms),
  retimeSetTrack: () => Promise.resolve(withEntry),
  removeSetTrack: () => removeSetTrack(),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));

let client: QueryClient;
function wrapper({ children }: { children: ReactNode }): JSX.Element {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.clearAllMocks();
  getSetDetail.mockResolvedValue(base);
});

describe('useSetRebuild', () => {
  it('replaces the cached set with what a write returns and refetches candidates', async () => {
    const { result } = renderHook(() => useSetRebuild(7), { wrapper });
    await waitFor(() => expect(result.current.detail).toEqual(base));
    const filters = { q: '', bpm: null, band: 6, genres: [] };
    client.setQueryData(setCandidatesKey(7, filters), []);
    getSetDetail.mockResolvedValue(withEntry); // the server after the add

    await act(async () => {
      await result.current.add({ trackId: 9, positionMs: 1000 });
    });

    expect(addSetTrack).toHaveBeenCalledWith(9, 1000);
    await waitFor(() => expect(result.current.detail?.entries.map((e) => e.track_id)).toEqual([9]));
    expect(client.getQueryState(setCandidatesKey(7, filters))?.isInvalidated).toBe(true);
  });

  it('remove updates the entries', async () => {
    getSetDetail.mockResolvedValueOnce(withEntry);
    removeSetTrack.mockImplementationOnce(() => {
      getSetDetail.mockResolvedValue(base);
      return Promise.resolve(base);
    });
    const { result } = renderHook(() => useSetRebuild(7), { wrapper });
    await waitFor(() => expect(result.current.detail?.entries).toHaveLength(1));
    act(() => result.current.remove(9));
    await waitFor(() => expect(result.current.detail?.entries).toHaveLength(0));
  });
});

describe('useSetRebuild ordering', () => {
  it('refetches the set after a write, so a stale response cannot stick', async () => {
    const { result } = renderHook(() => useSetRebuild(7), { wrapper });
    await waitFor(() => expect(result.current.detail).toEqual(base));
    addSetTrack.mockResolvedValueOnce({ ...base, inserted: true, comment_written: true }); // stale payload
    getSetDetail.mockResolvedValue(withEntry); // what the server really holds
    await act(async () => {
      await result.current.add({ trackId: 9, positionMs: 1000 });
    });
    await waitFor(() => expect(result.current.detail?.entries).toHaveLength(1));
  });
});
