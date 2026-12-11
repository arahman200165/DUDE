import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { EXPORT_MANIFEST_PATH, EXPORT_STRUCTURE_PATH, isSafeExportPath } from '@dude-devtools/savesphere';
import type { ExportManifest, ExportStructure } from '@dude-devtools/savesphere';
import { InkStore } from '@dude-devtools/savesphere-ink';
import type { PlacedStroke } from '@dude-devtools/savesphere-ink';
import { callerOf, openExportLibrary } from './export-fixture.js';
import type { ExportLibrary } from './export-fixture.js';
import { verifyPackage } from '../import/import-package.js';
import { readPackageToMap } from './package-reader.js';

/**
 * Ink blocks and image overlays in the complete export (Milestone 969, PD-223): the Markdown carries one line per block, the SVG sidecars are parts of kind `item-ink` under
 * `items/<name>.ink/`, an image links its original, and the exact strokes stay in the note's Yjs state.
 */
const open: ExportLibrary[] = [];
afterEach(async () => { while (open.length > 0) { const lib = open.pop()!; await lib.exports.idle(); await lib.hub.close(); } });

const decode = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);
const stroke = (id: string, color: string): PlacedStroke => ({
  id, tool: 'pen', brush: 'pressure-pen', size: 2.4, color, startTime: 1000,
  points: Array.from({ length: 10 }, (_, i) => ({ x: 20 + i * 7, y: 30 + Math.sin(i) * 9, t: i * 8, pressure: 0.5, tilt: 0.7, orientation: 3.9 })),
});

describe('export service: ink blocks and images', () => {
  it('writes the link, an SVG sidecar part per ink block and image overlay, and keeps the strokes in the state', async () => {
    const lib = await openExportLibrary();
    open.push(lib);
    const ss = lib.hub.ss!;
    const diagramSha = createHash('sha256').update(lib.originals.get('diagram.png')!).digest('hex');

    // an editor replica of the Ideas note adds an ink block, an image of the diagram with an overlay, and strokes
    const replica = new Y.Doc();
    Y.applyUpdate(replica, ss.docs.getState(lib.ids.ideas).state);
    const updates: Uint8Array[] = [];
    replica.on('update', (update: Uint8Array) => updates.push(update));
    replica.transact(() => {
      const fragment = replica.getXmlFragment('content');
      const ink = new Y.XmlElement('inkBlock');
      ink.setAttribute('blockId', 'ink-1');
      ink.setAttribute('height', 260 as unknown as string);
      const image = new Y.XmlElement('image');
      image.setAttribute('blockId', 'img-1');
      image.setAttribute('sha256', diagramSha);
      image.setAttribute('alt', 'The diagram');
      fragment.insert(fragment.length, [ink, image]);
    });
    new InkStore(replica, { container: 'ink:ink-1' }).addMany([stroke('a', 'auto'), stroke('b', '#1166cc')]);
    new InkStore(replica, { container: 'ink:img-1' }).addMany([stroke('c', '#cc2200')]);
    for (const update of updates) ss.docs.applyUpdate(lib.ids.ideas, update, null);

    const finished = await lib.exports.start({ includeVault: false }, callerOf(lib, true)).done;
    const files = await readPackageToMap(lib.exports.download(finished.id).file);
    const manifest = JSON.parse(decode(files.get(EXPORT_MANIFEST_PATH))) as ExportManifest;
    const structure = JSON.parse(decode(files.get(EXPORT_STRUCTURE_PATH))) as ExportStructure;
    const markdownPath = structure.items.find((i) => i.id === lib.ids.ideas)!.markdownPath;
    const stem = markdownPath.replace(/^items\//, '').replace(/\.md$/, '');
    const markdown = decode(files.get(markdownPath));

    expect(markdown).toContain(`![ink](${stem.replace(/ /g, '%20')}.ink/ink-1.svg) ^ink-1`);
    expect(markdown).toMatch(/!\[The diagram\]\(\.\.\/originals\/diagram\.png\) \^img-1/);

    const sidecars = manifest.parts.filter((p) => p.kind === 'item-ink');
    expect(sidecars.map((p) => p.path).sort()).toEqual([`items/${stem}.ink/img-1.svg`, `items/${stem}.ink/ink-1.svg`]);
    for (const part of sidecars) {
      expect(isSafeExportPath(part.path)).toBe(true);
      const svg = decode(files.get(part.path));
      expect(svg.startsWith('<svg ')).toBe(true);
      expect(createHash('sha256').update(files.get(part.path)!).digest('hex')).toBe(part.sha256);
    }
    expect(decode(files.get(`items/${stem}.ink/ink-1.svg`))).toContain('fill="#000000"');
    expect(decode(files.get(`items/${stem}.ink/ink-1.svg`))).toContain('fill="#1166cc"');
    expect(decode(files.get(`items/${stem}.ink/img-1.svg`))).toContain('fill="#cc2200"');

    // the exact copy is the Yjs state, strokes included
    const raw = JSON.parse(decode(files.get(`states/${lib.ids.ideas}.json`))) as { yjsStateBase64: string };
    const rebuilt = new Y.Doc();
    Y.applyUpdate(rebuilt, new Uint8Array(Buffer.from(raw.yjsStateBase64, 'base64')));
    expect([...rebuilt.getMap('ink:ink-1').keys()].sort()).toEqual(['a', 'b']);
    expect([...rebuilt.getMap('ink:img-1').keys()]).toEqual(['c']);
    // the importer reads a package with sidecar parts: they are listed and verified, and the note comes back from its state
    const verified = await verifyPackage(async () => createReadStream(lib.exports.download(finished.id).file));
    expect(verified.manifest.parts.filter((p) => p.kind === 'item-ink')).toHaveLength(2);
  });
});
