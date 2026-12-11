import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * `recognizeInk` against the real `windows-sys.exe` (Phase 32-SS4, Milestone 973 part B). Skipped when the helper is not built (`npm run electron:helper`) or is an older build without the
 * method. The assertions hold on a machine with no handwriting language pack too: they pin the protocol (probe, bounds, exit codes, stroke indexes), not the engine's reading.
 * Manual reading check: build the helper, then `build\windows-sys.exe --ink-recognize < request.json` with a `{"strokes":[{"start":0,"x":[..],"y":[..],"t":[..],"pressure":[..]}]}` file.
 */
const helperPath = resolve(process.env['DUDE_WINDOWS_SYS_HELPER'] ?? 'build/windows-sys.exe');

type Reply = { ok: boolean; result?: any; error?: string; code?: number };

function rpc(params: object): Promise<Reply> {
  return new Promise((ok, fail) => {
    const child = spawn(helperPath, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      if (buffer.includes('\n')) { child.stdin.end(); ok(JSON.parse(buffer.split('\n')[0]!) as Reply); }
    });
    child.once('error', fail);
    child.stdin.write(JSON.stringify({ id: 1, method: 'recognizeInk', params }) + '\n');
  });
}

/** A stroke drawn as a straight segment: enough for a well-formed round trip; whether it reads as a letter is the engine's business. */
const segment = (x0: number, y0: number, x1: number, y1: number, start: number) => {
  const n = 24;
  const at = (k: number) => k / (n - 1);
  return { start, x: Array.from({ length: n }, (_, k) => x0 + (x1 - x0) * at(k)), y: Array.from({ length: n }, (_, k) => y0 + (y1 - y0) * at(k)), t: Array.from({ length: n }, (_, k) => k * 8), pressure: new Array<number>(n).fill(0.5) };
};

function probeSync(): Reply | null {
  if (process.platform !== 'win32' || !existsSync(helperPath)) return null;
  const run = spawnSync(helperPath, [], { input: JSON.stringify({ id: 1, method: 'recognizeInk', params: { strokes: [] } }) + '\n', windowsHide: true, encoding: 'utf8', timeout: 30_000 });
  try { return JSON.parse(run.stdout.split('\n')[0] ?? '') as Reply; } catch { return null; }
}

const probe = probeSync();
const runnable = probe !== null && !(probe.ok === false && /Unknown method/i.test(probe.error ?? ''));

describe.skipIf(!runnable)('recognizeInk against the real helper', () => {
  it('answers the empty-stroke probe without recognizing anything', () => {
    expect(probe?.ok).toBe(true);
    expect(probe?.result).toMatchObject({ available: expect.any(Boolean), engine: 'windows-ink-recognizer', language: 'en', lines: [] });
    if (probe?.result.available === false) expect(probe.result.reason).toBe('handwriting-language-missing');
    else expect(probe?.result.recognizer).toMatch(/English/);
  });

  it('returns well-formed lines whose stroke indexes point into the request', async () => {
    const strokes = [segment(10, 10, 10, 60, 0), segment(30, 10, 30, 60, 400), segment(50, 10, 50, 60, 800)];
    const reply = await rpc({ strokes });
    expect(reply.ok).toBe(true);
    expect(reply.result.engine).toBe('windows-ink-recognizer');
    expect(Array.isArray(reply.result.lines)).toBe(true);
    for (const line of reply.result.lines as { text: string; strokeIndexes: number[] }[]) {
      expect(typeof line.text).toBe('string');
      for (const index of line.strokeIndexes) expect(index >= 0 && index < strokes.length).toBe(true);
    }
  }, 60_000);

  it('refuses hostile input in the native layer too (the TypeScript validator is the first gate)', async () => {
    const good = segment(0, 0, 10, 10, 0);
    for (const params of [
      {}, { strokes: 'x' }, { strokes: [{ ...good, x: good.x.slice(1) }] }, { strokes: [{ ...good, x: [...good.x.slice(1), 1e9] }] }, { strokes: [{ ...good, pressure: good.pressure.map(() => 2) }] },
      { strokes: [{ ...good, t: good.t.map(() => -1) }] }, { strokes: [{ ...good, x: [], y: [], t: [], pressure: [] }] }, { strokes: [{ ...good, start: -1 }] },
      { strokes: new Array(4001).fill(good) },
    ]) {
      const reply = await rpc(params);
      expect(reply.ok, JSON.stringify(params).slice(0, 80)).toBe(false);
    }
  }, 60_000);

  it('the worker restores CommonProgramFiles itself, and any unreadable request is a non-zero exit', () => {
    const scrubbed = { SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows', windir: process.env['windir'] ?? 'C:\\Windows', TEMP: process.env['TEMP'] ?? '', TMP: process.env['TMP'] ?? '' };
    const ok = spawnSync(helperPath, ['--ink-recognize'], { input: '{"strokes":[]}', env: scrubbed, windowsHide: true, encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ engine: 'windows-ink-recognizer', lines: [] });
    for (const input of ['', 'not json', '{"strokes":[{"start":0}]}', '[]']) {
      const bad = spawnSync(helperPath, ['--ink-recognize'], { input, env: scrubbed, windowsHide: true, encoding: 'utf8' });
      expect(bad.status, input).not.toBe(0);
    }
  }, 60_000);
});
