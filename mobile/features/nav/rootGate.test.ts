import { describe, expect, it } from 'vitest';
import { ROOT_ANCHOR, rootRedirect } from './rootGate';

describe('rootGate', () => {
  it('anchors the root stack on the main group, not setup', () => {
    expect(ROOT_ANCHOR).toBe('(main)');
  });

  it('sends a first run (no server URL) to setup', () => {
    expect(rootRedirect(false, '/')).toBe('/setup');
    expect(rootRedirect(false, '/settings')).toBe('/setup');
  });

  it('does not redirect while already on setup', () => {
    expect(rootRedirect(false, '/setup')).toBeNull();
  });

  it('never redirects once a URL is saved', () => {
    expect(rootRedirect(true, '/')).toBeNull();
    expect(rootRedirect(true, '/setup')).toBeNull();
  });
});
