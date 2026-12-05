import { describe, expect, it } from 'vitest';
import { chooseBase } from './baseSession';
import { session } from './fixtures';
import type { PreparedSession } from './sessionSnapshot';

const prepared = (fetchedAt: number, id = 's1'): PreparedSession => ({
  schemaVersion: 1, sessionId: id, playlistId: 7, playlistName: 'NYE', serverId: 'srv', fetchedAt, session: session({ id, name: 'prepared' }), tracks: {},
});
const live = (updatedAt: number, id = 's1'): { session: ReturnType<typeof session>; updatedAt: number } => ({ session: session({ id, name: 'live' }), updatedAt });

describe('chooseBase', () => {
  it('online: the live query wins', () => {
    expect(chooseBase({ reachable: true, routeSessionId: 's1', live: live(1), prepared: prepared(9) })?.source).toBe('live');
  });

  it('offline: the fresher copy of the route session wins', () => {
    expect(chooseBase({ reachable: false, routeSessionId: 's1', live: live(1), prepared: prepared(9) })?.source).toBe('prepared');
    expect(chooseBase({ reachable: false, routeSessionId: 's1', live: live(10), prepared: prepared(9) })?.source).toBe('live');
  });

  it('offline: a copy of another session loses to the prepared route session', () => {
    expect(chooseBase({ reachable: false, routeSessionId: 's1', live: live(99, 's0'), prepared: prepared(1) })?.session.name).toBe('prepared');
  });

  it('offline with nothing prepared: cached live, else null', () => {
    expect(chooseBase({ reachable: false, routeSessionId: 's1', live: live(1, 's0'), prepared: null })?.source).toBe('live');
    expect(chooseBase({ reachable: false, routeSessionId: 's1', live: null, prepared: null })).toBeNull();
    expect(chooseBase({ reachable: true, routeSessionId: 's1', live: null, prepared: prepared(1) })?.asOf).toBe(1);
  });
});
