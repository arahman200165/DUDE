import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TOOL_DEFINITIONS } from '../registry/tool-definitions';

// Drift check for the generated apps/web/public/manifest.webmanifest (scripts/generate-web-manifest.mjs,
// Phase 26 Item 9), mirroring security-doc.spec.ts.
describe('manifest.webmanifest (generated)', () => {
  const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'apps/web/public/manifest.webmanifest'), 'utf-8')) as {
    id: string;
    start_url: string;
    scope: string;
    icons: { purpose: string; src: string }[];
    shortcuts: { url: string }[];
    file_handlers: { action: string; accept: Record<string, string[]> }[];
    protocol_handlers: { protocol: string; url: string }[];
  };

  it('lists exactly the pwaShortcut tools, in order, capped at 10', () => {
    const expected = TOOL_DEFINITIONS.filter((tool) => tool.pwaShortcut)
      .sort((a, b) => a.pwaShortcut!.order - b.pwaShortcut!.order || a.id.localeCompare(b.id))
      .map((tool) => tool.route);
    expect(expected.length).toBeLessThanOrEqual(10);
    expect(manifest.shortcuts.map((shortcut) => shortcut.url), 'stale -- run npm run generate:registry').toEqual(expected);
  });

  it('handles exactly the file types tools claim via desktopOpen (same source as the desktop installer)', () => {
    const expected = [...new Set(TOOL_DEFINITIONS.flatMap((tool) => tool.desktopOpen?.extensions ?? []))].sort();
    expect(manifest.file_handlers.flatMap((handler) => Object.values(handler.accept).flat()).sort()).toEqual(expected);
  });

  it('uses the origin root as id and scope, the Deck as start_url and root-absolute navigation URLs (PD-210), and separates any/maskable icons', () => {
    expect(manifest.id).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.start_url).toBe('/app');
    for (const url of [...manifest.shortcuts.map((s) => s.url), ...manifest.protocol_handlers.map((p) => p.url), ...manifest.file_handlers.map((h) => h.action)]) {
      expect(url.startsWith('/'), url).toBe(true);
    }
    expect(manifest.file_handlers.map((handler) => handler.action)).toEqual(['/app']);
    expect(manifest.icons.every((icon) => icon.purpose === 'any' || icon.purpose === 'maskable')).toBe(true);
    expect(manifest.icons.some((icon) => icon.purpose === 'maskable')).toBe(true);
    expect(manifest.protocol_handlers).toEqual([{ protocol: 'web+dudedevtools', url: '/open-link?u=%s' }]);
  });

  // 32-SS3, Milestone 900 (PD-187): only the Hub build advertises a share target.
  describe('the share target (Hub build only)', () => {
    const read = (...parts: string[]) => readFileSync(resolve(process.cwd(), ...parts), 'utf-8');
    const hub = JSON.parse(read('apps/hub/web-static/manifest.hub.webmanifest')) as Record<string, unknown> & {
      share_target: { action: string; method: string; enctype: string; params: { title: string; text: string; url: string; files: { name: string; accept: string[] }[] } };
    };

    it('the GitHub Pages manifest has no share target', () => {
      expect(Object.keys(manifest)).not.toContain('share_target');
      expect(read('apps/web/public/manifest.webmanifest')).not.toContain('share_target');
    });

    it('the Hub manifest has a POST multipart share target to the path the Hub worker answers', () => {
      expect(hub.share_target.method).toBe('POST');
      expect(hub.share_target.enctype).toBe('multipart/form-data');
      expect(hub.share_target.action).toBe('/savesphere/share-target');
      expect(hub.share_target.params).toMatchObject({ title: 'title', text: 'text', url: 'url' });
      expect(hub.share_target.params.files).toEqual([{ name: 'files', accept: expect.arrayContaining(['image/*', 'application/*']) }]);
      // The worker's constant is the same string (a spec of the worker file reads it too).
      expect(read('apps/hub/web-static/hub-share-target.js')).toContain(`var SHARE_PATH = '${hub.share_target.action}';`);
    });

    it('is otherwise the Pages manifest, so an installed Hub PWA keeps its shortcuts, file handlers and icons', () => {
      const { share_target: _shareTarget, ...rest } = hub;
      expect(rest).toEqual(JSON.parse(read('apps/web/public/manifest.webmanifest')));
    });

    it('only index.hub.html links the Hub manifest; the Pages and desktop index stays on manifest.webmanifest', () => {
      expect(read('apps/web/src/index.hub.html')).toContain('<link rel="manifest" href="manifest.hub.webmanifest" />');
      expect(read('apps/web/src/index.html')).toContain('<link rel="manifest" href="manifest.webmanifest" />');
      expect(read('apps/web/src/index.html')).not.toContain('manifest.hub');
    });
  });
});
