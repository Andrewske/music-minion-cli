/**
 * `send` for the drainer: POST /api/offline/commands through the shared API
 * client. Any thrown error (network, non-2xx, bad body) leaves the batch
 * `sent`, and the drainer resends the same ids later.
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

export const createSend =
  (getClient: () => ApiClient) =>
  async (commands: readonly OutboxCommand[]): Promise<readonly CommandResult[]> => {
    const body = await getClient().post<unknown>(COMMANDS_ENDPOINT, { commands: commands.map(toWireCommand) });
    return parseCommandResponse(body);
  };
