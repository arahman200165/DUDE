// Run: node --no-warnings --experimental-transform-types live-probe.ts   (real network; records outcomes, asserts nothing: platforms change)
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { archiveOriginal } from './archive-original.ts';

const YTDLP = path.resolve('bin/yt-dlp.exe');
const JS = process.argv[2]; // optional: absolute path of a JS runtime, e.g. node.exe
const probes: Array<[string, string, number]> = [
  ['CC-BY short film on YouTube (Blender Foundation, Big Buck Bunny), cap 25 MiB', 'https://www.youtube.com/watch?v=YE7VzlLtp-4', 25 * 1024 * 1024],
  ['the first YouTube video (19 s), cap 25 MiB, standard licence but tiny', 'https://www.youtube.com/watch?v=jNQXAC9IVRw', 25 * 1024 * 1024],
  ['playlist URL (3 videos), --no-playlist + --playlist-items 1 + --max-downloads 1', 'https://www.youtube.com/playlist?list=PLwiyx1dc3P2JR9N8gQaQN_BCvlSlap7re', 25 * 1024 * 1024],
  ['video URL carrying a list= parameter', 'https://www.youtube.com/watch?v=jNQXAC9IVRw&list=PLwiyx1dc3P2JR9N8gQaQN_BCvlSlap7re', 25 * 1024 * 1024],
  ['option-injection text in a REAL host URL', 'https://www.youtube.com/watch?v=jNQXAC9IVRw&x=%20--exec%20calc', 25 * 1024 * 1024],
  ['Vimeo public staff-pick page', 'https://vimeo.com/76979871', 25 * 1024 * 1024],
];
for (const [label, url, cap] of probes) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ss3-live-'));
  const r = await archiveOriginal({ ytDlpPath: YTDLP, url, stagingDir: dir, maxBytes: cap, timeoutMs: 120_000, ...(JS !== undefined ? { jsRuntimePath: JS } : {}) });
  console.log(JSON.stringify({ jsRuntime: JS !== undefined, label, outcome: r.outcome, ms: r.durationMs, exit: r.exitCode, files: r.files.map((f) => `${f.name}:${f.bytes}${f.partial ? ':partial' : ''}`), reason: r.reason?.slice(0, 220), treeKilled: r.treeKilled, version: r.ytDlpVersion }));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
