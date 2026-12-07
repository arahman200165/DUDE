import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Launcher } from './archive-runner.js';

/**
 * A FAKE `yt-dlp` for the specs (32-SS3, Milestone 897): a small Node script written to a temp file and started through the launcher seam (`node <script> <args>`), so no real `yt-dlp` and no
 * network are needed. It observes what the runner passes (argv, environment, working directory) and misbehaves on request. It also MODELS the two lookups the spike proved on the real binary
 * (config files under the application-data, home and XDG directories, unless `--ignore-config`; plugin directories there, unless `--no-plugin-dirs`), so a spec can show that the sandbox
 * leaves both with nothing to find. The real-binary evidence stays in `docs/delivery/spikes/ss3/hub` (16 of 16, Windows).
 */
export type FakeMode =
  | 'ok' // writes one finished file and exits 0
  | 'ok101' // writes one finished file and exits 101 (`--max-downloads 1` reached)
  | 'ok-with-leftovers' // a finished file plus a stray partial file, exit 101
  | 'partial-only' // exits 0 with only a `.part` file
  | 'nothing' // exits 0 and writes nothing
  | 'hang' // never ends; has a grandchild
  | 'flood' // writes into the temporary directory forever; has a grandchild
  | 'flood-out' // writes into the output directory forever (no declared length)
  | 'signin' // fails with a sign-in message
  | 'unsupported' // fails with an unsupported-URL message
  | 'no-js-runtime' // fails with yt-dlp's missing-runtime warning
  | 'fail'; // exits 2

export interface FakeOptions {
  /** What `--version` answers (default `2026.01.01`). */
  version?: string;
  /** Bytes of the finished file (default 1024). */
  bytes?: number;
  /** The extension of the finished file (default `mp4`). */
  ext?: string;
}

const SCRIPT = (mode: string, version: string, bytes: number, ext: string): string => `
import { writeFileSync, mkdirSync, appendFileSync, existsSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }
const env = process.env;
const bases = [env.APPDATA, env.XDG_CONFIG_HOME, env.HOME && path.join(env.HOME, '.config')].filter(Boolean);
const lookups = {
  config: !args.includes('--ignore-config') ? bases.map((d) => path.join(d, 'yt-dlp', 'config')) : [],
  plugins: !args.includes('--no-plugin-dirs') ? bases.map((d) => path.join(d, 'yt-dlp', 'plugins')) : [],
};
const loaded = { config: lookups.config.filter((p) => existsSync(p)), plugins: lookups.plugins.filter((p) => existsSync(p)) };
writeFileSync(path.join(process.cwd(), 'stub-dump.json'), JSON.stringify({ argv: args, env, cwd: process.cwd(), lookups, loaded }));
const pIdx = args.indexOf('-P');
const out = args[pIdx + 1];
const tmpArg = args.find((a, i) => args[i - 1] === '-P' && a.startsWith('temp:'));
const tmp = tmpArg ? tmpArg.slice(5) : out;
mkdirSync(out, { recursive: true }); mkdirSync(tmp, { recursive: true });
const mode = ${JSON.stringify(mode)};
const finished = () => writeFileSync(path.join(out, 'abc123.${ext}'), Buffer.alloc(${bytes}, 1));
const grandchild = () => { const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' }); writeFileSync(path.join(process.cwd(), 'grandchild.pid'), String(g.pid)); };
if (mode === 'ok') { finished(); process.exit(0); }
if (mode === 'ok101') { finished(); process.exit(101); }
if (mode === 'ok-with-leftovers') { finished(); writeFileSync(path.join(tmp, 'other.mp4.part'), Buffer.alloc(10, 2)); process.exit(101); }
if (mode === 'partial-only') { writeFileSync(path.join(out, 'abc123.mp4.part'), Buffer.alloc(100, 1)); process.exit(0); }
if (mode === 'nothing') process.exit(0);
if (mode === 'signin') { console.error('ERROR: [youtube] abc: Sign in to confirm you\\u2019re not a bot. See https://github.com/yt-dlp/yt-dlp/wiki/FAQ'); process.exit(1); }
if (mode === 'unsupported') { console.error('ERROR: Unsupported URL: https://www.youtube.com/nothing'); process.exit(1); }
if (mode === 'no-js-runtime') { console.error('WARNING: [youtube] No supported JavaScript runtime could be found. Only deno is enabled by default'); process.exit(1); }
if (mode === 'fail') { console.error('ERROR: something else went wrong at https://cdn.example.org/secret/path?token=abc'); process.exit(2); }
if (mode === 'hang') { grandchild(); setInterval(() => {}, 1000); }
if (mode === 'flood' || mode === 'flood-out') {
  grandchild();
  const chunk = Buffer.alloc(256 * 1024, 7);
  const target = mode === 'flood' ? path.join(tmp, 'video.mp4.part') : path.join(out, 'video.mp4');
  setInterval(() => appendFileSync(target, chunk), 20);
}
`;

/** Writes the fake into `dir` and returns its path (it also serves as the "executable path" the settings hold: it is a file that exists). */
export function writeFakeYtDlp(dir: string, mode: FakeMode, options: FakeOptions = {}): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `fake-yt-dlp-${mode}.mjs`);
  writeFileSync(file, SCRIPT(mode, options.version ?? '2026.01.01', options.bytes ?? 1024, options.ext ?? 'mp4'));
  return file;
}

/** Starts the fake with Node instead of executing it. */
export const fakeLauncher: Launcher = (script, args) => ({ command: process.execPath, args: [script, ...args] });
