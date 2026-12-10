import { describe, expect, it } from 'vitest';
import { captureLinkPath, parseCaptureLink } from './capture-link';

const KEY = '0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b';

describe('the capture link', () => {
  it('reads the bare route, a mode word and a queue key', () => {
    expect(parseCaptureLink('dude-devtools://savesphere/capture')).toEqual({});
    expect(parseCaptureLink('/savesphere/capture')).toEqual({});
    for (const mode of ['note', 'link', 'photo'] as const) expect(parseCaptureLink(`dude-devtools://savesphere/capture?mode=${mode}`)).toEqual({ mode });
    expect(parseCaptureLink(`dude-devtools://savesphere/capture?shared=${KEY}`)).toEqual({ shared: KEY });
  });

  it('opens the bare route for parameters that are not valid, and never carries them', () => {
    for (const raw of ['dude-devtools://savesphere/capture?mode=other', 'dude-devtools://savesphere/capture?shared=nope', `dude-devtools://savesphere/capture?shared=${KEY.toUpperCase()}`, 'dude-devtools://savesphere/capture?text=secret', 'dude-devtools://savesphere/capture?']) {
      expect(parseCaptureLink(raw)).toEqual({});
    }
  });

  it('lets a valid queue key win over a mode, and ignores everything else', () => {
    expect(parseCaptureLink(`dude-devtools://savesphere/capture?mode=note&shared=${KEY}`)).toEqual({ shared: KEY });
    expect(parseCaptureLink('dude-devtools://savesphere/capture?mode=note&text=secret')).toEqual({ mode: 'note' });
  });

  it('is not a capture link at all for another route, host, scheme, fragment or trailing segment', () => {
    for (const raw of ['dude-devtools://savesphere/vault', 'dude-devtools://savesphere/capture/extra', 'dude-devtools://savesphere/capture#x', 'dude-devtools://tools/base64', 'https://savesphere/capture', '/savesphere/abc', '', 'dude-devtools://savesphere/capture?mode=note#x']) {
      expect(parseCaptureLink(raw), raw).toBeNull();
    }
  });

  it('builds router paths from validated links only', () => {
    expect(captureLinkPath({})).toBe('/savesphere/capture');
    expect(captureLinkPath({ mode: 'photo' })).toBe('/savesphere/capture?mode=photo');
    expect(captureLinkPath({ shared: KEY })).toBe(`/savesphere/capture?shared=${KEY}`);
    expect(captureLinkPath({ shared: 'not-a-key' })).toBe('/savesphere/capture');
    expect(captureLinkPath({ mode: 'bad' as never })).toBe('/savesphere/capture');
  });
});
