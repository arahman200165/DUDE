import { describe, expect, it } from 'vitest';
import { createUuidv7Generator } from '@dude-devtools/savesphere/ids';
import { createFakeCaptureFs } from './capture-fs.testing';
import { parseEnvelope } from './format';
import { createCaptureIntake, type CaptureLaunchPort } from './intake';
import { createCaptureQueueStore } from './store';

const KEY = '0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b';
const NOW = Date.parse('2026-12-08T10:00:00Z');

function setup(initial: string | null = null) {
  const fs = createFakeCaptureFs();
  let counter = 0;
  const gen = createUuidv7Generator(() => NOW, () => Uint8Array.from({ length: 10 }, (_, i) => (counter + i * 3) & 0xff));
  const store = createCaptureQueueStore({ fs, now: () => NOW, newKey: () => { counter += 1; return gen(); } });
  let pending = initial;
  let listener: (() => void) | null = null;
  let takes = 0;
  const launch: CaptureLaunchPort = {
    take: () => { takes += 1; const value = pending; pending = null; return value; },
    subscribe: (next) => { listener = next; return () => { listener = null; }; },
  };
  const opened: string[] = [];
  const intake = createCaptureIntake({ launch, store, now: () => NOW, navigate: (path) => { opened.push(path); } });
  return { fs, store, intake, opened, request: (link: string) => { pending = link; listener?.(); }, takes: () => takes, subscribed: () => listener !== null };
}

// An envelope exactly as the Kotlin intake writes it through org.json: unordered keys, `\/` escaped, a failures list.
const kotlinEnvelope = (key: string): string =>
  `{"files":[{"relPath":"files\\/000-report.pdf","size":4,"name":"report.pdf","sha256":"${'ab'.repeat(32)}","mime":"application\\/pdf"}],"clientAt":"2026-12-08T10:00:00.123Z","idempotencyKey":"${key}","channel":"share-android","version":1,"title":"Subject","url":"https:\\/\\/example.com\\/a","failures":[{"name":"gone.pdf","reason":"unreadable"}]}`;

describe('the capture intake hook-up', () => {
  it('opens the capture route for a pending launch request, once, and clears it', async () => {
    const { intake, opened, takes } = setup('dude-devtools://savesphere/capture?mode=note');
    const first = await intake.run();
    expect(opened).toEqual(['/savesphere/capture?mode=note']);
    expect(first.opened).toEqual({ mode: 'note' });
    await intake.run();
    expect(opened).toHaveLength(1);
    expect(takes()).toBe(2);
  });

  it('opens a queue key but turns anything that is not a capture link into nothing', async () => {
    const shared = setup(`dude-devtools://savesphere/capture?shared=${KEY}`);
    await shared.intake.run();
    expect(shared.opened).toEqual([`/savesphere/capture?shared=${KEY}`]);
    const bad = setup('dude-devtools://savesphere/vault');
    expect((await bad.intake.run()).opened).toBeNull();
    expect(bad.opened).toEqual([]);
    const content = setup('dude-devtools://savesphere/capture?text=a+secret+note');
    await content.intake.run();
    expect(content.opened).toEqual(['/savesphere/capture']);
    expect(JSON.stringify(content.opened)).not.toContain('secret');
  });

  it('survives a launch port that throws and a router that is not ready', async () => {
    const fs = createFakeCaptureFs();
    const store = createCaptureQueueStore({ fs, now: () => NOW, newKey: () => KEY });
    const throwing = createCaptureIntake({ launch: { take: () => { throw new Error('bridge'); }, subscribe: () => () => undefined }, store, now: () => NOW, navigate: () => undefined });
    expect((await throwing.run()).opened).toBeNull();
    const notReady = createCaptureIntake({ launch: { take: () => 'dude-devtools://savesphere/capture', subscribe: () => () => undefined }, store, now: () => NOW, navigate: () => { throw new Error('not ready'); } });
    expect((await notReady.run()).opened).toEqual({});
  });

  it('opens a request that arrives while the app runs, through the subscription', async () => {
    const { intake, opened, request, subscribed } = setup();
    const stop = intake.start();
    await intake.run();
    expect(subscribed()).toBe(true);
    request('dude-devtools://savesphere/capture?mode=link');
    await intake.run();
    expect(opened).toEqual(['/savesphere/capture?mode=link']);
    stop();
    expect(subscribed()).toBe(false);
  });

  it('reads what the Kotlin intake wrote: a complete capture is in the queue, a marked one is not, and an old dead copy is swept', async () => {
    const { fs, store, intake } = setup();
    const complete = '0198a1b2-c3d4-7e5f-8a6b-111111111111';
    fs.put(`${complete}/envelope.json`, kotlinEnvelope(complete));
    fs.put(`${complete}/files/000-report.pdf`, 'PDF!');
    const running = createUuidv7Generator(() => NOW - 1000, () => Uint8Array.from({ length: 10 }, (_, i) => i + 5))();
    fs.put(`${running}/.partial`, '');
    const oldKey = createUuidv7Generator(() => NOW - 2 * 60 * 60 * 1000, () => Uint8Array.from({ length: 10 }, (_, i) => i))();
    fs.put(`${oldKey}/.partial`, '');
    fs.put(`${oldKey}/files/000-a.bin`, 'x');
    const outcome = await intake.run();
    const queue = outcome.queue!;
    expect(queue.swept.partialsRemoved).toBe(1);
    expect(queue.scan.captures.map((c) => c.key)).toEqual([complete]);
    expect(queue.scan.incomplete).toContain(running);
    expect(queue.scan.incomplete).not.toContain(oldKey);
    expect(queue.summary.waiting).toBe(1);
    expect(queue.entries[0]).toMatchObject({ key: complete, label: 'locally saved', preview: 'Subject', fileCount: 1 });
    expect(await store.get(complete)).toMatchObject({ envelope: { channel: 'share-android', url: 'https://example.com/a', title: 'Subject', failures: [{ name: 'gone.pdf', reason: 'unreadable' }] } });
    expect(intake.latest()).toBe(queue);
  });

  it('fails, with a fixed code, a Kotlin capture whose staged file is gone, and keeps an oversized text for the owner to see', async () => {
    const { fs, intake } = setup();
    const lost = '0198a1b2-c3d4-7e5f-8a6b-333333333333';
    fs.put(`${lost}/envelope.json`, kotlinEnvelope(lost));
    const big = '0198a1b2-c3d4-7e5f-8a6b-444444444444';
    fs.put(`${big}/envelope.json`, JSON.stringify({ version: 1, idempotencyKey: big, channel: 'share-android', clientAt: '2026-12-08T10:00:00.000Z', text: 'é'.repeat(200 * 1024), files: [] }));
    const queue = (await intake.run()).queue!;
    expect(queue.failedNow).toBe(2);
    const byKey = new Map(queue.entries.map((entry) => [entry.key, entry]));
    expect(byKey.get(lost)).toMatchObject({ state: 'failed', canRetry: false });
    expect(byKey.get(big)).toMatchObject({ state: 'failed', canRetry: false });
    expect(byKey.get(big)!.failureMessage).toContain('256 KiB');
  });

  it('answers the same run to a call made during a run, and never throws for an unreadable queue', async () => {
    const { fs, intake } = setup();
    fs.failWhen((entry) => entry.startsWith('remove:'));
    const a = intake.run();
    const b = intake.run();
    expect(await a).toBe(await b);
  });

  it('accepts the envelope shape the Kotlin intake writes (the contract spec)', () => {
    const parsed = parseEnvelope(kotlinEnvelope(KEY), KEY);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value.files[0]).toMatchObject({ relPath: 'files/000-report.pdf', mime: 'application/pdf', size: 4 });
  });

  it('tells the app after every pass that read the queue, so it can ask the upload job to look, and survives a callback that throws', async () => {
    const fs = createFakeCaptureFs();
    const store = createCaptureQueueStore({ fs, now: () => NOW, newKey: () => KEY });
    fs.put(`${KEY}/envelope.json`, kotlinEnvelope(KEY));
    fs.put(`${KEY}/files/000-report.pdf`, 'abcd');
    const seen: number[] = [];
    const intake = createCaptureIntake({ launch: { take: () => null, subscribe: () => () => undefined }, store, now: () => NOW, navigate: () => undefined, onReconciled: (queue) => { seen.push(queue.summary.waiting); throw new Error('job'); } });
    expect((await intake.run()).queue?.summary.waiting).toBe(1);
    expect(seen).toEqual([1]);
  });
});
