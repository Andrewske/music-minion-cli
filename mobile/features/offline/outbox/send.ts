/**
 * `send` for the drainer: POST /api/offline/commands through one pinned API
 * client, with the server identity the batch was written against
 * (`expectedServerId`). The pi checks it before any write and answers 409
 * `server_mismatch` for the whole batch; that becomes a `ServerMismatchError`.
 * Any other thrown error (network, non-2xx, bad body) leaves the batch `sent`,
 * and the drainer resends the same ids later.
 */
import type { ApiClient } from '@music-minion/shared';
import type { CommandResult, CommandResultStatus, OutboxCommand } from './outboxTypes';

export const COMMANDS_ENDPOINT = '/offline/commands';

/** Exactly the fields the backend's `OfflineCommandIn` model accepts. */
export interface WireCommand {
  readonly id: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly entityKeys: readonly string[];
}

const STATUSES: ReadonlySet<string> = new Set<CommandResultStatus>([
  'applied', 'duplicate', 'conflict', 'invalid', 'mismatch', 'unsupported', 'blocked',
]);

export const toWireCommand = (c: OutboxCommand): WireCommand => ({
  id: c.id,
  kind: c.kind,
  payload: c.payload,
  entityKeys: c.entityKeys,
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

const toResult = (raw: unknown, index: number): CommandResult => {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.status !== 'string' || !STATUSES.has(raw.status)) {
    throw new Error(`${COMMANDS_ENDPOINT}: result ${index} malformed: ${JSON.stringify(raw)}`);
  }
  const status = raw.status as CommandResultStatus;
  return typeof raw.error === 'string' ? { id: raw.id, status, error: raw.error } : { id: raw.id, status };
};

/** Validates `{results: [...]}`; throws (=> retry later) on anything else. */
export const parseCommandResponse = (body: unknown): CommandResult[] => {
  if (!isRecord(body) || !Array.isArray(body.results)) {
    throw new Error(`${COMMANDS_ENDPOINT}: response has no results array`);
  }
  return body.results.map(toResult);
};

export const SERVER_MISMATCH = 'server_mismatch';

/** The reached server is not the one the batch was written for; nothing was applied. */
export interface ServerMismatchError extends Error {
  readonly code: typeof SERVER_MISMATCH;
  readonly expectedServerId: string;
  readonly actualServerId: string | null;
}

export const serverMismatchError = (expectedServerId: string, actualServerId: string | null): ServerMismatchError =>
  Object.assign(
    new Error(`${COMMANDS_ENDPOINT}: expected server ${expectedServerId}, reached ${actualServerId ?? 'an unidentified server'}`),
    { code: SERVER_MISMATCH, expectedServerId, actualServerId } as const,
  );

export const isServerMismatchError = (err: unknown): err is ServerMismatchError =>
  err instanceof Error && (err as Partial<ServerMismatchError>).code === SERVER_MISMATCH;

/**
 * The shared client surfaces only `detail` of an error body, so the pi sends
 * `detail: "server_mismatch: <serverId>"` beside `{error, serverId}`.
 */
export const mismatchServerId = (err: unknown): string | null | undefined => {
  if (!isRecord(err) || err.status !== 409 || typeof err.message !== 'string') return undefined;
  if (!err.message.startsWith(SERVER_MISMATCH)) return undefined;
  const id = err.message.slice(SERVER_MISMATCH.length).replace(/^:\s*/, '').trim();
  return id.length > 0 ? id : null;
};

/** A `send` bound to one client and one expected server identity (pinned per drain run). */
export const createSend =
  (client: ApiClient, expectedServerId: string) =>
  async (commands: readonly OutboxCommand[]): Promise<readonly CommandResult[]> => {
    const body = { expectedServerId, commands: commands.map(toWireCommand) };
    const response = await client.post<unknown>(COMMANDS_ENDPOINT, body).catch((err: unknown) => {
      const actual = mismatchServerId(err);
      throw actual === undefined ? err : serverMismatchError(expectedServerId, actual);
    });
    return parseCommandResponse(response);
  };
