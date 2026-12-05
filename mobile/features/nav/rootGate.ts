/**
 * Root navigator gate: which route the app opens on and when to force setup.
 *
 * ROOT_ANCHOR is the root Stack's initial route. Without it expo-router falls
 * back to the first declared screen (`setup`), which is what a reopen from the
 * launcher showed when the process survived for the playback service and the
 * JS runtime re-ran `main` with no initial URL.
 */
export const ROOT_ANCHOR = '(main)';

export const SETUP_PATH = '/setup';

/** Path to redirect to, or null to render the navigator. */
export const rootRedirect = (isConfigured: boolean, pathname: string): string | null =>
  !isConfigured && pathname !== SETUP_PATH ? SETUP_PATH : null;
