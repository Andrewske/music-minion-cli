/**
 * Zustand wrapper over the pure connectivity transitions. Persistence (manual
 * toggle + known server_id) is injected so tests never touch AsyncStorage.
 */
import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import {
  INITIAL_CONNECTIVITY,
  applyProbe,
  parsePrefs,
  prefsOf,
  type ConnectivityState,
  type ProbeResult,
  type WsStatus,
} from './connectivity';

export interface KeyValueStore {
  readonly getItem: (key: string) => Promise<string | null>;
  readonly setItem: (key: string, value: string) => Promise<void>;
}

export const PREFS_KEY = 'music-minion-offline-connectivity';

export interface ConnectivityStore extends ConnectivityState {
  readonly hydrated: boolean;
  readonly hydrate: () => Promise<void>;
  readonly recordProbe: (result: ProbeResult, now: number) => void;
  readonly setWsStatus: (status: WsStatus) => void;
  readonly setManualOffline: (on: boolean) => void;
}

type Get = StoreApi<ConnectivityStore>['getState'];

const persist = (kv: KeyValueStore, get: Get): void => {
  kv.setItem(PREFS_KEY, JSON.stringify(prefsOf(get()))).catch(() => undefined);
};

const loadPrefs = async (kv: KeyValueStore): Promise<ReturnType<typeof parsePrefs>> => {
  try {
    const raw = await kv.getItem(PREFS_KEY);
    return parsePrefs(raw === null ? null : (JSON.parse(raw) as unknown));
  } catch {
    return parsePrefs(null);
  }
};

export const createConnectivityStore = (kv: KeyValueStore): UseBoundStore<StoreApi<ConnectivityStore>> =>
  create<ConnectivityStore>()((set, get) => ({
    ...INITIAL_CONNECTIVITY,
    hydrated: false,
    hydrate: async () => {
      if (get().hydrated) return;
      const prefs = await loadPrefs(kv);
      // A probe may have landed first: keep its fresher server_id.
      set((s) => ({ ...prefs, knownServerId: s.knownServerId ?? prefs.knownServerId, hydrated: true }));
    },
    recordProbe: (result, now) => {
      const before = get().knownServerId;
      set((s) => applyProbe(s, result, now));
      if (get().knownServerId !== before) persist(kv, get);
    },
    setWsStatus: (wsStatus) => set({ wsStatus }),
    setManualOffline: (manualOffline) => {
      set({ manualOffline });
      persist(kv, get);
    },
  }));
