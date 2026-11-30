import 'react-native-get-random-values';

if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout !== 'function') {
  AbortSignal.timeout = (ms) => {
    const controller = new AbortController();
    const err = new Error('The operation timed out.');
    err.name = 'TimeoutError';
    setTimeout(() => controller.abort(err), ms);
    return controller.signal;
  };
}

if (typeof crypto !== 'undefined' && !crypto.randomUUID) {
  crypto.randomUUID = () => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0'));
    return [
      hex.slice(0, 4).join(''),
      hex.slice(4, 6).join(''),
      hex.slice(6, 8).join(''),
      hex.slice(8, 10).join(''),
      hex.slice(10).join(''),
    ].join('-');
  };
}

import { AppRegistry } from 'react-native';
import TrackPlayer from '@rntp/player';

// Headless-safe entry (RNTP autoStartJs): a headless boot by the playback
// service runs this file with no Activity, so nothing here may load the app
// tree. 'main' is registered as a stub; only when Android actually runs it
// (an Activity mounted the root view) do we load expo-router, which
// re-registers 'main' with the real root, and hand over to that runnable.
const lazyMain = (appParameters, displayMode) => {
  require('expo-router/entry');
  const real = AppRegistry.getRunnable('main');
  if (real === lazyMain) throw new Error("index.js: expo-router/entry did not register the 'main' component");
  real(appParameters, displayMode);
};
AppRegistry.registerRunnable('main', lazyMain);

TrackPlayer.registerBackgroundEventHandler(() => require('./services/playback'));
// Process-scoped: also runs on a headless start, so lockscreen/headset
// next/prev reach the local player with no UI. Setup + remote handlers must
// be registered synchronously here (RNTP 5.11+).
TrackPlayer.registerPlaybackSession(() => require('./services/playbackSession').startPlaybackSession());
