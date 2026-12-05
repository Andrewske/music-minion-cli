import { describe, expect, it, vi } from 'vitest';
import { handleServerRemote, serverRemoteIntent, type ServerRemoteState } from './serverRemote';

const track = { id: 1, title: 'A' };
const playing: ServerRemoteState = { isThisDeviceActive: true, isPlaying: true, currentTrack: track };

const fakeStore = (state: ServerRemoteState) => {
  const pause = vi.fn(async () => undefined);
  const resume = vi.fn(async () => undefined);
  return { pause, resume, port: { getState: () => ({ ...state, pause, resume }) } };
};

describe('serverRemoteIntent', () => {
  it('maps a pause press on the playing phone to the store pause', () => {
    expect(serverRemoteIntent('pause', playing)).toBe('pause');
  });

  it('maps a play press on the paused phone to the store resume', () => {
    expect(serverRemoteIntent('play', { ...playing, isPlaying: false })).toBe('resume');
  });

  it('leaves the store alone when it already agrees', () => {
    expect(serverRemoteIntent('pause', { ...playing, isPlaying: false })).toBeNull();
    expect(serverRemoteIntent('play', playing)).toBeNull();
  });

  it('never drives another device or an empty player', () => {
    expect(serverRemoteIntent('pause', { ...playing, isThisDeviceActive: false })).toBeNull();
    expect(serverRemoteIntent('play', { isThisDeviceActive: true, isPlaying: false, currentTrack: null })).toBeNull();
  });
});

describe('handleServerRemote', () => {
  it('pauses natively and tells the server (store pause POSTs)', async () => {
    const store = fakeStore(playing);
    const press = { performDefault: vi.fn() };
    await handleServerRemote('pause', press, store.port);
    expect(press.performDefault).toHaveBeenCalledOnce();
    expect(store.pause).toHaveBeenCalledOnce();
    expect(store.resume).not.toHaveBeenCalled();
  });

  it('resumes natively and through the store', async () => {
    const store = fakeStore({ ...playing, isPlaying: false });
    const press = { performDefault: vi.fn() };
    await handleServerRemote('play', press, store.port);
    expect(press.performDefault).toHaveBeenCalledOnce();
    expect(store.resume).toHaveBeenCalledOnce();
  });

  it('only runs the native operation when the phone is not the player', async () => {
    const store = fakeStore({ ...playing, isThisDeviceActive: false });
    const press = { performDefault: vi.fn() };
    await handleServerRemote('pause', press, store.port);
    expect(press.performDefault).toHaveBeenCalledOnce();
    expect(store.pause).not.toHaveBeenCalled();
  });
});
