import { describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '@music-minion/shared';
import { ApiError } from '@music-minion/shared';
import { COMMANDS_ENDPOINT, createSend, isServerMismatchError, mismatchServerId, parseCommandResponse, toWireCommand } from './send';
import type { OutboxCommand } from './outboxTypes';

const command: OutboxCommand = {
  id: 'c1',
  kind: 'bucket.assign',
  payload: { bucketId: 'b', trackId: 3 },
  entityKeys: ['bucket:b'],
  baseRevision: 4,
  createdAt: '2026-11-30T00:00:00.000Z',
  serverId: 'srv',
  schemaVersion: 1,
};

const clientReturning = (body: unknown): { client: ApiClient; post: ReturnType<typeof vi.fn> } => {
  const post = vi.fn(async () => body);
  const client = { request: vi.fn(), post, getBaseUrl: () => 'http://x/api' } as unknown as ApiClient;
  return { client, post };
};

describe('send mapping', () => {
  it('sends only the fields the backend model accepts', () => {
    expect(toWireCommand(command)).toEqual({ id: 'c1', kind: 'bucket.assign', payload: { bucketId: 'b', trackId: 3 }, entityKeys: ['bucket:b'] });
  });

  it('POSTs {expectedServerId, commands} and maps per-command results', async () => {
    const { client, post } = clientReturning({ results: [{ id: 'c1', status: 'conflict', error: 'bucket gone', result: null }] });
    const results = await createSend(client, 'srv')([command]);
    expect(post).toHaveBeenCalledWith(COMMANDS_ENDPOINT, { expectedServerId: 'srv', commands: [toWireCommand(command)] });
    expect(results).toEqual([{ id: 'c1', status: 'conflict', error: 'bucket gone' }]);
  });

  it('drops a null error', () => {
    expect(parseCommandResponse({ results: [{ id: 'c1', status: 'applied', error: null }] })).toEqual([{ id: 'c1', status: 'applied' }]);
  });

  it('throws (so the drainer retries the same ids) on unknown status or a bad body', () => {
    expect(() => parseCommandResponse({ results: [{ id: 'c1', status: 'weird' }] })).toThrow(/result 0 malformed/);
    expect(() => parseCommandResponse({ detail: 'oops' })).toThrow(/no results array/);
  });

  it('propagates client errors', async () => {
    const client = { request: vi.fn(), post: vi.fn(async () => Promise.reject(new Error('HTTP 500'))), getBaseUrl: () => '' } as unknown as ApiClient;
    await expect(createSend(client, 'srv')([command])).rejects.toThrow('HTTP 500');
  });

  it('turns a 409 server_mismatch into a ServerMismatchError', async () => {
    const post = vi.fn(async () => Promise.reject(new ApiError(409, 'server_mismatch: pi-b')));
    const client = { request: vi.fn(), post, getBaseUrl: () => '' } as unknown as ApiClient;
    const err: unknown = await createSend(client, 'srv')([command]).catch((e: unknown) => e);
    expect(isServerMismatchError(err)).toBe(true);
    expect(err).toMatchObject({ expectedServerId: 'srv', actualServerId: 'pi-b' });
  });

  it('only a 409 starting with server_mismatch counts', () => {
    expect(mismatchServerId(new ApiError(409, 'server_mismatch'))).toBeNull();
    expect(mismatchServerId(new ApiError(409, 'other conflict'))).toBeUndefined();
    expect(mismatchServerId(new ApiError(500, 'server_mismatch: x'))).toBeUndefined();
    expect(mismatchServerId(new Error('server_mismatch: x'))).toBeUndefined();
  });
});
