import { describe, expect, it } from 'vitest';
import { splitMirrorFile } from '@dude-devtools/savesphere';
import { createEngineKit, createIncomingKit, payload, sha } from './mirror-test-kit';

/** Ink and image SVG sidecars (Milestone 969, PD-223): written beside the note's file, read-only toward the document. */
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="200" viewBox="0 0 800 200">\n<path d="M1 1Z" fill="#000000"/>\n</svg>';
const BODY = 'Hello\n\n![ink](item.ink/ink1.svg) ^ink1\n';
const withInk = (svg = SVG) => payload({ body: BODY, inkSidecars: [{ blockId: 'ink1', svg }] });
const sidecarsOf = (kit: ReturnType<typeof createEngineKit>): string[] => kit.mem.files().filter((f) => f.endsWith('.svg'));

describe('mirror engine: ink sidecars', () => {
  it('writes each SVG beside the file in <stem>.ink and points the link at it', async () => {
    const kit = createEngineKit();
    const result = await kit.engine.push(kit.grant, withInk());
    expect(result).toMatchObject({ outcome: 'written', sidecars: { written: 1, replaced: 0, editsIgnored: 0 } });
    const [svgPath] = sidecarsOf(kit);
    expect(svgPath).toMatch(/^Work\/Meeting notes.* \[[0-9a-f]{8}\]\.ink\/ink1\.svg$/);
    expect(kit.mem.text(svgPath!)).toBe(SVG);
    const md = kit.mem.files().find((f) => f.endsWith('.md') && !f.startsWith('.savesphere/'))!;
    const stem = svgPath!.split('/').slice(-2)[0]!;
    expect(splitMirrorFile(kit.mem.text(md)!).body).toContain(`![ink](${stem.replace(/ /g, '%20')}/ink1.svg) ^ink1`);
    // the journal base is the document form, so the next merge compares like with like
    expect(kit.journal.row(kit.grant.id, payload().itemId)!.baseBody).toBe(BODY);
  });

  it('leaves an identical sidecar alone on the next push', async () => {
    const kit = createEngineKit();
    await kit.engine.push(kit.grant, withInk());
    const before = kit.mem.calls.length;
    const again = await kit.engine.push(kit.grant, withInk());
    expect(again).toEqual({ outcome: 'unchanged' });
    expect(kit.mem.calls.slice(before).filter((c) => /^(writeTemp|writeNew|rename)/.test(c))).toEqual([]);
  });

  it('puts back an edited sidecar, counts the edit as ignored and never reads it', async () => {
    const kit = createEngineKit();
    await kit.engine.push(kit.grant, withInk());
    const [svgPath] = sidecarsOf(kit);
    kit.mem.put(svgPath!, '<svg>scribbled over</svg>');
    const result = await kit.engine.push(kit.grant, withInk());
    expect(result.sidecars).toEqual({ written: 0, replaced: 1, editsIgnored: 1 });
    expect(kit.mem.text(svgPath!)).toBe(SVG);
    expect(sha(kit.mem.text(svgPath!)!)).toBe(sha(SVG));
  });

  it('refuses nothing it cannot write: a link in the way is left alone', async () => {
    const kit = createEngineKit();
    await kit.engine.push(kit.grant, withInk());
    const [svgPath] = sidecarsOf(kit);
    kit.mem.put(svgPath!, '', 'link');
    const result = await kit.engine.push(kit.grant, withInk('<svg>new</svg>'));
    expect(result.sidecars).toBeUndefined();
  });
});

describe('mirror incoming: ink sidecars are read-only', () => {
  it('an edit to an SVG is skipped, queues nothing and is not looked at as a note', async () => {
    const kit = createIncomingKit();
    const path = await kit.pushNote({ body: BODY, inkSidecars: [{ blockId: 'ink1', svg: SVG }] });
    const svgPath = kit.mem.files().find((f) => f.endsWith('.svg'))!;
    kit.mem.put(svgPath, '<svg>edited</svg>');
    expect(await kit.incoming.processPath(kit.grant, svgPath)).toEqual({ kind: 'skipped', reason: 'read-only-sidecar' });
    expect(kit.events).toEqual([]);
    expect(path.endsWith('.md')).toBe(true);
  });
});
