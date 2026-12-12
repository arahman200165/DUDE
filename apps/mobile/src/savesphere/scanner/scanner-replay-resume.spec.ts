import { describe, expect, it, vi } from 'vitest';
import { addScanToNote } from './destinations';
import { DAY_MS, NOTE, SCAN_A, SCAN_B, SCAN_C, answerOf, createFakeAttach, useSpies, createFakeScanFs, scanFiles } from './scanner-replay.testing';

useSpies(vi.fn);

/**
 * The Milestone 982 scanner replay matrix, part three (32-SS4 Track B gate, PD-228): the production `resumeScanPages` and `discardScan` of `wiring.ts` over mocked ports (the capture runtime, the attach path, the
 * native module and the `expo-file-system` adapter), so the real composition of the drain and the sweep is what runs. Deterministic, no timers.
 */

const wired = vi.hoisted(() => ({
  fs: null as unknown as import('./pending').ScanFs,
  attach: null as unknown as { upload: unknown; addAttachment: unknown },
  attachThrows: false,
  discarded: [] as string[],
}));
vi.mock('../capture/capture-runtime', () => ({ notifyCaptureQueueChanged: () => undefined, requestCaptureUpload: async () => undefined }));
vi.mock('../capture/queue', () => ({ getCaptureQueueStore: () => ({ create: async () => undefined }) }));
vi.mock('../note-attach/port', () => ({ createNoteAttachDeps: () => { if (wired.attachThrows) throw new Error('no runtime'); return wired.attach; } }));
vi.mock('./scanner-native', () => ({ scannerNative: () => ({ discard: async (id: string) => { wired.discarded.push(id); } }), scanAvailability: async () => ({ state: 'available' }) }));
vi.mock('./pending-fs', () => ({
  expoScanFs: () => new Proxy({}, { get: (_target, name: string) => (...args: unknown[]) => (wired.fs as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(...args) }),
}));

describe('resumeScanPages (the production pass on note open and on reconnect)', () => {
  const rigWired = (pages: number) => {
    const log: string[] = [];
    wired.fs = createFakeScanFs({ [SCAN_A]: scanFiles(pages) }, log);
    wired.attachThrows = false;
    wired.discarded.length = 0;
    return { fs: wired.fs as ReturnType<typeof createFakeScanFs>, log };
  };

  it('offline then online: pages recorded while offline are uploaded when the pass runs again, then the directory goes', async () => {
    const { fs, log } = rigWired(3);
    const { resumeScanPages } = await import('./wiring');
    const offline = createFakeAttach(log, () => 'transient');
    wired.attach = offline.attach;
    await addScanToNote({ fs, attach: offline.attach, place: () => true, now: () => 10 }, NOTE, answerOf(SCAN_A, 3));
    expect(await resumeScanPages({} as never)).toBe(0);
    expect(fs.dirs.has(SCAN_A)).toBe(true);
    const online = createFakeAttach(log);
    wired.attach = online.attach;
    expect(await resumeScanPages({} as never)).toBe(3);
    expect(online.uploadedFiles()).toEqual(['page-001.jpg', 'page-002.jpg', 'page-003.jpg']);
    expect(fs.dirs.has(SCAN_A)).toBe(false);
    // A second pass has nothing to do and nothing to delete.
    log.length = 0;
    expect(await resumeScanPages({} as never)).toBe(0);
    expect(log).toEqual([]);
  });

  it('sweeps an abandoned scan on the same pass but never one with a refused page', async () => {
    const { fs } = rigWired(2);
    fs.dirs.set(SCAN_B, new Map(Object.entries(scanFiles(1))));
    fs.dirs.set(SCAN_C, new Map(Object.entries(scanFiles(1))));
    const { resumeScanPages } = await import('./wiring');
    const refusing = createFakeAttach([], () => 'refused');
    await addScanToNote({ fs, attach: refusing.attach, place: () => true, now: () => 10 }, NOTE, answerOf(SCAN_A, 2));
    fs.ages[SCAN_A] = 60 * DAY_MS;
    fs.ages[SCAN_B] = 2 * DAY_MS;
    fs.ages[SCAN_C] = 60_000;
    wired.attach = createFakeAttach().attach;
    expect(await resumeScanPages({} as never)).toBe(0);
    expect([...fs.dirs.keys()].sort()).toEqual([SCAN_A, SCAN_C].sort());
  });

  it('never throws: a missing runtime or a failing file layer is a pass that did nothing', async () => {
    const { fs } = rigWired(1);
    const { resumeScanPages } = await import('./wiring');
    wired.attach = createFakeAttach().attach;
    await addScanToNote({ fs, attach: createFakeAttach(undefined, () => 'transient').attach, place: () => true, now: () => 1 }, NOTE, answerOf(SCAN_A, 1));
    wired.attachThrows = true;
    await expect(resumeScanPages({} as never)).resolves.toBe(0);
    wired.attachThrows = false;
    wired.fs = { ...fs, list: async () => { throw new Error('storage gone'); } } as unknown as typeof wired.fs;
    await expect(resumeScanPages({} as never)).resolves.toBe(0);
    expect(fs.dirs.has(SCAN_A)).toBe(true);
  });

  it('discardScan (the owner closing the sheet) reaches the native module and never throws', async () => {
    rigWired(1);
    const { discardScan } = await import('./wiring');
    await expect(discardScan(SCAN_A)).resolves.toBeUndefined();
    expect(wired.discarded).toEqual([SCAN_A]);
  });
});
