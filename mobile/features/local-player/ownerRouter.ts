/**
 * Routes native events and remote commands to the local or the server path,
 * but only once the local player's persisted state is restored. On a cold or
 * headless start the in-memory owner is 'server' until restore runs, so an
 * early lockscreen press or a backlogged native event would otherwise take
 * the server path while the persisted owner is local.
 */
export type OwnerRouter = <T>(local: () => Promise<T>, server: () => Promise<T>) => Promise<T>;

export const createOwnerRouter = (ready: () => Promise<void>, ownsLocal: () => boolean): OwnerRouter =>
  async <T>(local: () => Promise<T>, server: () => Promise<T>): Promise<T> => {
    // A failed restore leaves the default owner; routing must still happen.
    await ready().catch(() => undefined);
    return ownsLocal() ? local() : server();
  };
