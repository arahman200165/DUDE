/**
 * SPIKE (32-SS3, proof 3): `archiveOriginal` under the PD-191 archive sandbox rules. Prototype, not production code.
 *
 * Rules implemented: closed host list checked BEFORE spawning; `--ignore-config` and no cookies/browser cookies, no plugins, no exec,
 * no update; `shell:false` with an argument vector and the URL after `--`; a scrubbed environment whose home/appdata/temp all point
 * into a job-owned directory; cwd is the job-owned staging directory; a byte cap enforced by watching the directory (and by
 * `--max-filesize` as a second line); a wall-clock timeout; the whole process TREE is killed (`taskkill /T /F` on Windows).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/** Exact host or subdomain match. */
export const VIDEO_HOSTS: readonly string[] = [
  'youtube.com', 'youtu.be', 'vimeo.com', 'tiktok.com', 'instagram.com', 'x.com', 'twitter.com', 'facebook.com', 'fb.watch',
  'reddit.com', 'twitch.tv', 'dailymotion.com', 'bilibili.com',
];

export type ArchiveOutcome = 'completed' | 'refused' | 'timeout' | 'size-cap' | 'failed' | 'needs-sign-in' | 'unsupported';

export interface ArchiveOptions {
  ytDlpPath: string;
  url: string;
  stagingDir: string;
  maxBytes: number;
  timeoutMs: number;
  /** TEST ONLY: extra allowed hosts and schemes, and arguments placed before the fixed ones (a stub script), and extra args after them. */
  testOnly?: { allowHosts?: string[]; allowHttp?: boolean; prefixArgs?: string[]; omitMaxFilesize?: boolean; extraArgs?: string[]; skipIgnoreConfig?: boolean; skipNoPluginDirs?: boolean; env?: Record<string, string> };
  pollMs?: number;
  /** Owner-set absolute path of a JS runtime (deno, node, bun or quickjs). YouTube needs one to solve its player challenge; the scrubbed PATH hides any on PATH. */
  jsRuntimePath?: string;
}

export interface ArchiveFile { name: string; bytes: number; partial: boolean }
export interface ArchiveResult {
  bytesCounted?: number;
  outcome: ArchiveOutcome;
  reason?: string;
  files: ArchiveFile[];
  ytDlpVersion?: string;
  exitCode?: number | null;
  durationMs: number;
  treeKilled: boolean;
  stderrTail: string;
  argv?: string[];
}

export function hostAllowed(hostname: string, extra: readonly string[] = []): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return [...VIDEO_HOSTS, ...extra].some((d) => h === d || h.endsWith(`.${d}`));
}

/** The job-owned private home: no user config, cache or plugin directory is ever visible to yt-dlp. */
export function scrubbedEnv(jobHome: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const sys = process.env['SystemRoot'] ?? 'C:\\Windows';
  const env: NodeJS.ProcessEnv = {
    SystemRoot: sys, windir: sys,
    PATH: `${sys}\\System32`,
    TEMP: path.join(jobHome, 'tmp'), TMP: path.join(jobHome, 'tmp'),
    USERPROFILE: jobHome, HOME: jobHome, APPDATA: path.join(jobHome, 'appdata'), LOCALAPPDATA: path.join(jobHome, 'localappdata'),
    XDG_CONFIG_HOME: path.join(jobHome, 'xdg-config'), XDG_CACHE_HOME: path.join(jobHome, 'xdg-cache'),
    // never forwarded: proxy variables (the owner's proxy is not the job's business), every DUDE_*, tokens, cookies, NODE_OPTIONS
    ...extra,
  };
  return env;
}

export function detectVersion(ytDlpPath: string, jobHome: string, prefixArgs: string[] = []): string | null {
  for (const d of ['tmp', 'appdata', 'localappdata', 'xdg-config', 'xdg-cache']) mkdirSync(path.join(jobHome, d), { recursive: true });
  const r = spawnSync(ytDlpPath, [...prefixArgs, '--ignore-config', '--version'], { shell: false, windowsHide: true, encoding: 'utf8', timeout: 20_000, env: scrubbedEnv(jobHome), cwd: jobHome });
  const v = (r.stdout ?? '').trim();
  return r.status === 0 && /^\d{4}\.\d{2}\.\d{2}/.test(v) ? v : null;
}

function dirBytes(dir: string, skip: string): { total: number; files: ArchiveFile[] } {
  let total = 0;
  const files: ArchiveFile[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (full === skip) continue;
      if (entry.isDirectory()) walk(full);
      else {
        try {
          const size = statSync(full).size;
          total += size;
          files.push({ name: path.relative(dir, full), bytes: size, partial: /\.(part|ytdl|temp)$/i.test(entry.name) });
        } catch { /* file vanished */ }
      }
    }
  };
  walk(dir);
  return { total, files };
}

export function killTree(pid: number): boolean {
  if (process.platform === 'win32') {
    const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
    return r.status === 0;
  }
  try { process.kill(-pid, 'SIGKILL'); return true; } catch { try { process.kill(pid, 'SIGKILL'); return true; } catch { return false; } }
}

export function buildArgs(o: ArchiveOptions, jobHome: string, target: string = o.url): string[] {
  const args = [
    ...(o.testOnly?.prefixArgs ?? []),
    ...(o.testOnly?.skipIgnoreConfig === true ? [] : ['--ignore-config']),
    ...(o.testOnly?.skipNoPluginDirs === true ? [] : ['--no-plugin-dirs']),
    '--no-cookies-from-browser', '--no-cookies', '--no-playlist', '--playlist-items', '1', '--max-downloads', '1',
    ...(o.testOnly?.omitMaxFilesize === true ? [] : ['--max-filesize', String(o.maxBytes)]),
    '--no-mtime', '--restrict-filenames', '--no-exec', '--no-update', '--no-remote-components', '--no-warnings', '--no-progress', '--no-write-comments',
    '--socket-timeout', '20', '--retries', '2', '--fragment-retries', '2', '--no-cache-dir',
    '-f', 'b', '-P', path.join(o.stagingDir, 'out'), '-P', `temp:${path.join(o.stagingDir, 'dl-tmp')}`, '-o', '%(id)s.%(ext)s',
    ...(o.jsRuntimePath !== undefined ? ['--js-runtimes', `${path.basename(o.jsRuntimePath, path.extname(o.jsRuntimePath)).toLowerCase()}:${o.jsRuntimePath}`] : []),
    ...(o.testOnly?.extraArgs ?? []),
    '--', target,
  ];
  return args;
}

export async function archiveOriginal(o: ArchiveOptions): Promise<ArchiveResult> {
  const started = Date.now();
  const fail = (outcome: ArchiveOutcome, reason: string): ArchiveResult => ({ outcome, reason, files: [], durationMs: Date.now() - started, treeKilled: false, stderrTail: '' });
  // 1. refuse BEFORE spawning
  let url: URL;
  try { url = new URL(o.url); } catch { return fail('refused', 'bad-url'); }
  const httpOk = o.testOnly?.allowHttp === true;
  if (!(url.protocol === 'https:' || (httpOk && url.protocol === 'http:'))) return fail('refused', 'scheme');
  if (url.username !== '' || url.password !== '') return fail('refused', 'userinfo');
  if (!hostAllowed(url.hostname, o.testOnly?.allowHosts)) return fail('refused', 'host-not-allowed');
  if (!existsSync(o.ytDlpPath)) return fail('unsupported', 'needs-yt-dlp');
  // 2. job-owned directories
  const jobHome = path.join(o.stagingDir, '.home');
  for (const d of ['', 'tmp', 'appdata', 'localappdata', 'xdg-config', 'xdg-cache']) mkdirSync(path.join(jobHome, d), { recursive: true });
  mkdirSync(path.join(o.stagingDir, 'out'), { recursive: true });
  mkdirSync(path.join(o.stagingDir, 'dl-tmp'), { recursive: true });
  const ytDlpVersion = detectVersion(o.ytDlpPath, jobHome, o.testOnly?.prefixArgs ?? []);
  if (ytDlpVersion === null) return fail('unsupported', 'version-check-failed');
  const argv = buildArgs(o, jobHome, url.href); // the NORMALISED URL (percent-encoded, no raw spaces), after `--`
  const child = spawn(o.ytDlpPath, argv, { shell: false, windowsHide: true, cwd: o.stagingDir, env: scrubbedEnv(jobHome, o.testOnly?.env), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderrTail = '';
  const keep = (d: Buffer): void => { stderrTail = (stderrTail + d.toString('utf8')).slice(-4096); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  let outcome: ArchiveOutcome | null = null;
  let treeKilled = false;
  const kill = (why: ArchiveOutcome): void => {
    if (outcome !== null) return;
    outcome = why;
    treeKilled = child.pid !== undefined ? killTree(child.pid) : false;
  };
  const timer = setTimeout(() => kill('timeout'), o.timeoutMs);
  const watcher = setInterval(() => {
    try { if (dirBytes(path.join(o.stagingDir, 'out'), '').total + dirBytes(path.join(o.stagingDir, 'dl-tmp'), '').total > o.maxBytes) kill('size-cap'); } catch { /* yt-dlp writes its in-progress file to dl-tmp and moves it to out at the end, so both count; the process TEMP (.home/tmp, the PyInstaller unpack, ~20 MB) does not */ }
  }, o.pollMs ?? 200);
  const exitCode = await new Promise<number | null>((resolve) => { child.on('exit', (code) => resolve(code)); child.on('error', () => resolve(null)); });
  clearTimeout(timer);
  clearInterval(watcher);
  const outDir = dirBytes(path.join(o.stagingDir, 'out'), '');
  const tmpDir = dirBytes(path.join(o.stagingDir, 'dl-tmp'), '');
  const files = [...outDir.files, ...tmpDir.files.map((f) => ({ ...f, name: `dl-tmp/${f.name}`, partial: true }))]; // anything still in dl-tmp is, by definition, unfinished
  const finalOutcome: ArchiveOutcome = outcome ?? classifyExit(exitCode, redact(stderrTail), files);
  return { bytesCounted: outDir.total + tmpDir.total, outcome: finalOutcome, reason: finalOutcome === 'completed' ? undefined : redact(stderrTail).split('\n').filter(Boolean).pop(), files, ytDlpVersion, exitCode, durationMs: Date.now() - started, treeKilled, stderrTail: redact(stderrTail), argv };
}

const redact = (s: string): string => s.replace(/https?:\/\/\S+/g, (u) => { try { return new URL(u).origin + '/…'; } catch { return '<url>'; } });

function classifyExit(code: number | null, stderr: string, files: ArchiveFile[]): ArchiveOutcome {
  // `--max-downloads 1` makes yt-dlp exit 101 ("Maximum number of downloads reached") on a SUCCESSFUL single download.
  if ((code === 0 || code === 101) && files.some((f) => !f.partial)) return 'completed';
  if (/sign in|log ?in|confirm you.re not a bot|cookies|private video|members-only|age-restricted/i.test(stderr)) return 'needs-sign-in';
  if (/Unsupported URL|No video formats|is not a valid URL/i.test(stderr)) return 'unsupported';
  return 'failed';
}
