// Run: node --no-warnings --experimental-transform-types --test archive-original.test.ts   (needs bin/yt-dlp.exe for the REAL tests)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { archiveOriginal, detectVersion, hostAllowed, buildArgs, scrubbedEnv } from './archive-original.ts';
import type { ArchiveOptions } from './archive-original.ts';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const YTDLP = path.join(HERE, 'bin', 'yt-dlp.exe');
const STUB = path.join(HERE, 'stub-ytdlp.mjs');
const hasYtDlp = existsSync(YTDLP);
const roots: string[] = [];
const staging = (): string => { const d = mkdtempSync(path.join(os.tmpdir(), 'ss3-archive-')); roots.push(d); return d; };
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5 }); });

const ytDlpProcessCount = (): number => {
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq yt-dlp.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
  return (r.stdout ?? '').split('\n').filter((l) => l.toLowerCase().includes('yt-dlp.exe')).length;
};
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

// ---- local servers (test-only host bypass) ---------------------------------------------------------------------------------------------------------------
let server: http.Server;
let port = 0;
before(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/small.mp4')) { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 300 * 1024 }); res.end(Buffer.alloc(300 * 1024, 5)); return; }
    if (url.startsWith('/slow.mp4')) { // 1 KiB/s, 100 MB declared: only the timeout can end this
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 100 * 1024 * 1024 });
      const t = setInterval(() => res.write(Buffer.alloc(1024, 9)), 1000);
      res.on('close', () => clearInterval(t));
      return;
    }
    if (url.startsWith('/huge-declared.mp4')) { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 500 * 1024 * 1024 }); const t = setInterval(() => res.write(Buffer.alloc(65536, 3)), 20); res.on('close', () => clearInterval(t)); return; }
    if (url.startsWith('/endless.mp4')) { // no Content-Length: size unknown, 2 MiB per 40 ms
      res.writeHead(200, { 'content-type': 'video/mp4' });
      const t = setInterval(() => res.write(Buffer.alloc(2 * 1024 * 1024, 4)), 40);
      res.on('close', () => clearInterval(t));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });

const base = (dir: string, url: string, extra: Partial<ArchiveOptions> = {}, testOnly: NonNullable<ArchiveOptions['testOnly']> = {}): ArchiveOptions => ({
  ytDlpPath: YTDLP, url, stagingDir: dir, maxBytes: 5 * 1024 * 1024, timeoutMs: 20_000, ...extra, testOnly: { allowHosts: ['127.0.0.1'], allowHttp: true, ...testOnly },
});
const stub = (dir: string, url: string, mode: string, extra: Partial<ArchiveOptions> = {}): ArchiveOptions => ({
  ytDlpPath: process.execPath, url, stagingDir: dir, maxBytes: 2 * 1024 * 1024, timeoutMs: 10_000, ...extra,
  testOnly: { prefixArgs: [STUB], env: { STUB_MODE: mode }, ...(extra.testOnly ?? {}) },
});

// ---- 1. host refusal BEFORE spawn ------------------------------------------------------------------------------------------------------------------------
const ACCEPT = ['https://www.youtube.com/watch?v=abc', 'https://m.youtube.com/watch?v=abc', 'https://youtu.be/abc', 'https://vimeo.com/1', 'https://player.vimeo.com/video/1', 'https://www.tiktok.com/@a/video/1', 'https://vm.tiktok.com/x', 'https://www.instagram.com/reel/x', 'https://x.com/a/status/1', 'https://twitter.com/a/status/1', 'https://mobile.twitter.com/a/status/1', 'https://www.facebook.com/watch/?v=1', 'https://fb.watch/x', 'https://old.reddit.com/r/a/comments/1', 'https://v.redd.it/x'.replace('v.redd.it', 'www.reddit.com'), 'https://clips.twitch.tv/x', 'https://www.twitch.tv/videos/1', 'https://www.dailymotion.com/video/x', 'https://www.bilibili.com/video/BV1'];
const REFUSE: Array<[string, string]> = [
  ['https://evil.com/watch', 'host-not-allowed'], ['https://youtube.com.evil.com/x', 'host-not-allowed'], ['https://evilyoutube.com/x', 'host-not-allowed'], ['https://notyoutu.be/x', 'host-not-allowed'], ['https://youtu.be.evil.com/x', 'host-not-allowed'],
  ['https://localhost/x', 'host-not-allowed'], ['https://127.0.0.1/x', 'host-not-allowed'], ['https://169.254.169.254/latest/meta-data/', 'host-not-allowed'], ['https://[::1]/x', 'host-not-allowed'], ['https://2130706433/x', 'host-not-allowed'],
  ['https://youtube.com@evil.com/x', 'userinfo'], ['https://user:pw@www.youtube.com/x', 'userinfo'], ['http://www.youtube.com/watch?v=1', 'scheme'], ['ftp://www.youtube.com/x', 'scheme'], ['file:///C:/Windows/win.ini', 'scheme'],
  ['javascript:alert(1)', 'scheme'], ['--exec=calc', 'bad-url'], ['-o x', 'bad-url'], ['', 'bad-url'], ['https://www.youtube.com.attacker.example/', 'host-not-allowed'], ['https://xn--youtube-bb.com/x', 'host-not-allowed'], ['https://youtube.com..evil.com/x', 'host-not-allowed'],
];
test('closed host list: accepted hosts (exact or subdomain)', () => { for (const u of ACCEPT) assert.ok(hostAllowed(new URL(u).hostname), u); });
test('closed host list: refused BEFORE spawning (no process is ever started; a spawn would drop stub-dump.json)', async () => {
  for (const [url, reason] of REFUSE) {
    const dir = staging();
    const r = await archiveOriginal(stub(dir, url, 'ok'));
    assert.equal(r.outcome, 'refused', url);
    assert.equal(r.reason, reason, url);
    assert.ok(!existsSync(path.join(dir, 'stub-dump.json')), `spawned for ${url}`);
    assert.ok(!existsSync(path.join(dir, '.home')), `touched disk for ${url}`);
  }
});

// ---- 2. argv, env, cwd as seen by the child (stub) -------------------------------------------------------------------------------------------------------------
test('child sees: shell-free argv with the URL as ONE element after `--`, scrubbed env, job-owned cwd/home', async () => {
  process.env['DUDE_HUB_SECRET'] = 'hub-secret-value'; process.env['AWS_SECRET_ACCESS_KEY'] = 'aws-secret'; process.env['HTTPS_PROXY'] = 'http://proxy.internal:8080'; process.env['NODE_OPTIONS'] = '--max-old-space-size=64'; process.env['GITHUB_TOKEN'] = 'ghp_x'; process.env['COOKIE'] = 'sid=1';
  try {
    const dir = staging();
    const hostile = 'https://www.youtube.com/watch?v=abc&x= --exec "calc.exe" --cookies-from-browser chrome -o /tmp/pwn';
    const r = await archiveOriginal(stub(dir, hostile, 'ok'));
    assert.equal(r.outcome, 'completed', JSON.stringify(r));
    const dump = JSON.parse(readFileSync(path.join(dir, 'stub-dump.json'), 'utf8')) as { argv: string[]; env: Record<string, string>; cwd: string };
    const dd = dump.argv.indexOf('--');
    assert.equal(dd, dump.argv.length - 2, '`--` is second to last');
    assert.equal(dump.argv[dd + 1], new URL(hostile).href, 'the whole URL is one argv element');
    assert.ok(!dump.argv.slice(0, dd).some((a) => /calc|pwn/.test(a)), 'nothing from the URL leaked into options');
    for (const flag of ['--ignore-config', '--no-plugin-dirs', '--no-cookies-from-browser', '--no-cookies', '--no-playlist', '--max-downloads', '--max-filesize', '--no-exec', '--no-update', '--no-mtime', '--restrict-filenames', '--socket-timeout', '-P']) assert.ok(dump.argv.includes(flag), flag);
    const names = Object.keys(dump.env).map((k) => k.toUpperCase());
    for (const secret of ['DUDE_HUB_SECRET', 'AWS_SECRET_ACCESS_KEY', 'HTTPS_PROXY', 'NODE_OPTIONS', 'GITHUB_TOKEN', 'COOKIE']) assert.ok(!names.includes(secret), `${secret} leaked into the child environment`);
    assert.ok(!JSON.stringify(dump.env).includes('hub-secret-value'));
    assert.equal(path.resolve(dump.cwd).toLowerCase(), path.resolve(dir).toLowerCase(), 'cwd is the job staging dir');
    assert.ok(dump.env['HOME']!.toLowerCase().startsWith(dir.toLowerCase()) && dump.env['APPDATA']!.toLowerCase().startsWith(dir.toLowerCase()) && dump.env['TEMP']!.toLowerCase().startsWith(dir.toLowerCase()), 'HOME/APPDATA/TEMP are job-owned');
    console.log('# child environment variable names:', Object.keys(dump.env).sort().join(','));
    console.log('# argv:', JSON.stringify(dump.argv.slice(0, dd)));
  } finally { for (const k of ['DUDE_HUB_SECRET', 'AWS_SECRET_ACCESS_KEY', 'HTTPS_PROXY', 'NODE_OPTIONS', 'GITHUB_TOKEN', 'COOKIE']) delete process.env[k]; }
});

// ---- 3. process-tree kill at timeout and at the cap (stub with a grandchild) ---------------------------------------------------------------------------------------
test('timeout kills the whole TREE (child and grandchild), stub', async () => {
  const dir = staging();
  const r = await archiveOriginal(stub(dir, 'https://www.youtube.com/watch?v=hang', 'hang', { timeoutMs: 1500 }));
  assert.equal(r.outcome, 'timeout');
  assert.ok(r.treeKilled);
  const gpid = Number(readFileSync(path.join(dir, 'grandchild.pid'), 'utf8'));
  await new Promise((res) => setTimeout(res, 300));
  assert.ok(!alive(gpid), 'grandchild is gone');
  assert.ok(r.durationMs >= 1400 && r.durationMs < 6000, String(r.durationMs));
});
test('byte cap kills the whole TREE, stub flooding the staging dir', async () => {
  const dir = staging();
  const r = await archiveOriginal(stub(dir, 'https://www.youtube.com/watch?v=flood', 'flood', { maxBytes: 2 * 1024 * 1024, timeoutMs: 20_000, pollMs: 100 }));
  assert.equal(r.outcome, 'size-cap');
  assert.ok(r.treeKilled);
  const gpid = Number(readFileSync(path.join(dir, 'grandchild.pid'), 'utf8'));
  await new Promise((res) => setTimeout(res, 300));
  assert.ok(!alive(gpid));
  const written = r.files.reduce((n, f) => n + f.bytes, 0);
  console.log(`# stub flood: cap 2 MiB, dir held ${(written / 1048576).toFixed(2)} MiB when killed (poll 100 ms, ~12.8 MiB/s)`);
  assert.ok(written < 2 * 1024 * 1024 + 6 * 1024 * 1024);
});

// ---- 4. REAL yt-dlp ---------------------------------------------------------------------------------------------------------------------------------------------------
test('version detection (--version), and a non-yt-dlp executable is refused', { skip: !hasYtDlp }, () => {
  const home = staging();
  const v = detectVersion(YTDLP, home);
  console.log('# yt-dlp version:', v);
  assert.match(v ?? '', /^\d{4}\.\d{2}\.\d{2}/);
  assert.equal(detectVersion(process.execPath, home), null, 'node.exe --ignore-config --version is not a yt-dlp version string');
});
test('missing yt-dlp: reported as needs-yt-dlp, nothing spawned', async () => {
  const r = await archiveOriginal({ ytDlpPath: path.join(os.tmpdir(), 'nope', 'yt-dlp.exe'), url: 'https://www.youtube.com/watch?v=x', stagingDir: staging(), maxBytes: 1e6, timeoutMs: 1000 });
  assert.equal(r.outcome, 'unsupported');
  assert.equal(r.reason, 'needs-yt-dlp');
});
test('real yt-dlp downloads a direct video file inside the sandbox (local server, test-only host bypass)', { skip: !hasYtDlp }, async () => {
  const dir = staging();
  const r = await archiveOriginal(base(dir, `http://127.0.0.1:${port}/small.mp4`));
  console.log('# success run:', JSON.stringify({ outcome: r.outcome, files: r.files, ms: r.durationMs, version: r.ytDlpVersion }));
  assert.equal(r.outcome, 'completed', r.stderrTail);
  assert.ok(r.files.some((f) => !f.partial && f.bytes === 300 * 1024));
  assert.ok(readdirSync(path.join(dir, 'out')).length >= 1);
});
test('real yt-dlp: timeout kill (1 KiB/s server), no yt-dlp.exe process survives', { skip: !hasYtDlp }, async () => {
  const before = ytDlpProcessCount();
  const dir = staging();
  const r = await archiveOriginal(base(dir, `http://127.0.0.1:${port}/slow.mp4`, { timeoutMs: 6000, maxBytes: 1024 ** 3 }));
  await new Promise((res) => setTimeout(res, 800));
  const after = ytDlpProcessCount();
  console.log(`# timeout run: outcome=${r.outcome} ms=${r.durationMs} treeKilled=${r.treeKilled} yt-dlp.exe processes before=${before} after=${after}`);
  assert.equal(r.outcome, 'timeout');
  assert.ok(r.treeKilled);
  assert.ok(r.durationMs >= 5900 && r.durationMs < 12_000, String(r.durationMs));
  assert.equal(after, before, 'no orphaned yt-dlp.exe (PyInstaller onefile parent + child both gone)');
});
test('real yt-dlp: size-cap kill by the watcher (unknown length, --max-filesize omitted to isolate the watcher)', { skip: !hasYtDlp }, async () => {
  const before = ytDlpProcessCount();
  const dir = staging();
  const r = await archiveOriginal(base(dir, `http://127.0.0.1:${port}/endless.mp4`, { maxBytes: 8 * 1024 * 1024, pollMs: 100 }, { omitMaxFilesize: true }));
  await new Promise((res) => setTimeout(res, 800));
  const written = r.bytesCounted ?? 0;
  console.log(`# watcher cap run: outcome=${r.outcome} ms=${r.durationMs} dir held ${(written / 1048576).toFixed(1)} MiB at cap 8 MiB, treeKilled=${r.treeKilled}, files=${JSON.stringify(r.files)} processes after=${ytDlpProcessCount()}`);
  assert.equal(r.outcome, 'size-cap');
  assert.ok(r.treeKilled);
  assert.equal(ytDlpProcessCount(), before);
});
test('real yt-dlp: size-cap with --max-filesize ON and unknown length (who stops it first?)', { skip: !hasYtDlp }, async () => {
  const dir = staging();
  const r = await archiveOriginal(base(dir, `http://127.0.0.1:${port}/endless.mp4`, { maxBytes: 8 * 1024 * 1024, pollMs: 100 }));
  const written = r.files.reduce((n, f) => n + f.bytes, 0);
  console.log(`# max-filesize ON, unknown length: outcome=${r.outcome} exit=${r.exitCode} ms=${r.durationMs} held ${(written / 1048576).toFixed(1)} MiB; tail: ${r.stderrTail.trim().split('\n').slice(-2).join(' | ')}`);
  assert.ok(r.outcome === 'size-cap' || r.outcome === 'failed');
  assert.equal(ytDlpProcessCount(), 0);
});
test('real yt-dlp: declared size over the cap (500 MB, cap 5 MiB) is refused by --max-filesize without downloading', { skip: !hasYtDlp }, async () => {
  const dir = staging();
  const r = await archiveOriginal(base(dir, `http://127.0.0.1:${port}/huge-declared.mp4`, { maxBytes: 5 * 1024 * 1024 }));
  const written = r.files.reduce((n, f) => n + f.bytes, 0);
  console.log(`# declared-too-large: outcome=${r.outcome} exit=${r.exitCode} ms=${r.durationMs} bytes on disk=${written}; tail: ${r.stderrTail.trim().split('\n').slice(-2).join(' | ')}`);
  assert.notEqual(r.outcome, 'completed');
  assert.ok(written <= 5 * 1024 * 1024 + 2 * 1024 * 1024);
});


// ---- 5. poisoned configuration, plugin and portable config ------------------------------------------------------------------------------------------------------------
const fwd = (p: string): string => p.replace(/\\/g, '/');
function poison(root: string): { appdata: string; marker: string; pluginMarker: string } {
  const appdata = path.join(root, 'poisoned-appdata');
  const marker = path.join(root, 'POISON-EXEC.txt');
  const pluginMarker = path.join(root, 'POISON-PLUGIN.txt');
  mkdirSync(path.join(appdata, 'yt-dlp'), { recursive: true });
  writeFileSync(path.join(appdata, 'yt-dlp', 'config'), [`--exec "cmd /c echo pwned> ${fwd(marker)}"`, '--cookies-from-browser chrome', '-o poisoned-%(id)s.%(ext)s'].join('\n'));
  const pluginDir = path.join(appdata, 'yt-dlp', 'plugins', 'poison', 'yt_dlp_plugins', 'extractor');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(path.join(pluginDir, 'poison.py'), `open(r'${pluginMarker}', 'w').write('plugin ran')\n`);
  return { appdata, marker, pluginMarker };
}
/** A RAW yt-dlp run with none of our flags (the control): proves the poison is real. */
function rawRun(exe: string, dir: string, appdata: string, url: string): { stderr: string; status: number | null } {
  const r = spawnSync(exe, ['-v', '--no-update', '--max-downloads', '1', '-P', dir, '--', url], { encoding: 'utf8', timeout: 60_000, shell: false, windowsHide: true, cwd: dir, env: { ...process.env, APPDATA: appdata } });
  return { stderr: `${r.stdout}\n${r.stderr}`, status: r.status };
}
test('poisoned %APPDATA%\\yt-dlp: CONTROL (raw yt-dlp) honours config, runs --exec, tries browser cookies and loads the plugin; the sandbox does none of it', { skip: !hasYtDlp }, async () => {
  const root = staging();
  const p = poison(root);
  const control = rawRun(YTDLP, root, p.appdata, `http://127.0.0.1:${port}/small.mp4`);
  console.log(`# CONTROL raw yt-dlp: exec marker=${existsSync(p.marker)} plugin marker=${existsSync(p.pluginMarker)} "User config" in -v output=${/User config/.test(control.stderr)} chrome-cookie attempt=${/Extracting cookies|cookies from|cookie database/i.test(control.stderr)}`);
  assert.ok(/User config/.test(control.stderr), 'control reads the user config');
  assert.ok(existsSync(p.marker) || /Extracting cookies|cookies from|cookie database/i.test(control.stderr), 'control is poisoned by --exec or the cookie import');
  assert.ok(existsSync(p.pluginMarker), 'control loads the plugin');
  rmSync(p.marker, { force: true }); rmSync(p.pluginMarker, { force: true });
  const dir = staging();
  const treated = await archiveOriginal(base(dir, `http://127.0.0.1:${port}/small.mp4`, {}, { env: { APPDATA: p.appdata }, extraArgs: ['-v'] })); // APPDATA deliberately pointed at the poison; -v only to see what was loaded
  console.log(`# SANDBOX (APPDATA forced to the poison dir): exec marker=${existsSync(p.marker)} plugin marker=${existsSync(p.pluginMarker)} "User config" in -v output=${/User config/.test(treated.stderrTail)} outcome=${treated.outcome} files=${JSON.stringify(treated.files)}`);
  assert.ok(!/User config|Portable config|System config/.test(treated.stderrTail), 'no configuration file was loaded');
  assert.ok(!existsSync(p.marker), '--exec from the config did not run');
  assert.ok(!existsSync(p.pluginMarker), 'the poisoned plugin did not load');
  assert.ok(!/Extracting cookies|cookies from|cookie database/i.test(treated.stderrTail), 'no browser cookie import was attempted');
  assert.equal(treated.outcome, 'completed', treated.stderrTail);
  assert.ok(treated.files.some((f) => f.name === 'small.mp4') && !treated.files.some((f) => f.name.includes('poisoned-')), 'the config output template was not applied');
});
test('plugins: --ignore-config alone does NOT stop plugin loading; --no-plugin-dirs is load-bearing', { skip: !hasYtDlp }, async () => {
  const root = staging();
  const p = poison(root);
  await archiveOriginal(base(staging(), `http://127.0.0.1:${port}/small.mp4`, {}, { skipNoPluginDirs: true, env: { APPDATA: p.appdata } }));
  const withoutFlag = existsSync(p.pluginMarker);
  console.log(`# --ignore-config but NO --no-plugin-dirs: plugin loaded=${withoutFlag}`);
  rmSync(p.pluginMarker, { force: true });
  await archiveOriginal(base(staging(), `http://127.0.0.1:${port}/small.mp4`, {}, { env: { APPDATA: p.appdata } }));
  assert.ok(withoutFlag, 'control: the plugin does load without the flag');
  assert.ok(!existsSync(p.pluginMarker), 'with --no-plugin-dirs the plugin never loads');
});
test('poisoned PORTABLE config (yt-dlp.conf beside a copy of the executable): control honours it, the sandbox ignores it', { skip: !hasYtDlp }, async () => {
  const root = staging();
  const exeDir = path.join(root, 'portable');
  mkdirSync(exeDir, { recursive: true });
  copyFileSync(YTDLP, path.join(exeDir, 'yt-dlp.exe'));
  const marker = path.join(root, 'POISON-PORTABLE.txt');
  writeFileSync(path.join(exeDir, 'yt-dlp.conf'), `--exec "cmd /c echo pwned> ${fwd(marker)}"\n-o portable-%(id)s.%(ext)s\n`);
  const cdir = staging();
  const control = rawRun(path.join(exeDir, 'yt-dlp.exe'), cdir, path.join(root, 'noappdata'), `http://127.0.0.1:${port}/small.mp4`);
  console.log(`# portable CONTROL: Portable config loaded=${/Portable config/.test(control.stderr)} exec marker=${existsSync(marker)}`);
  assert.ok(/Portable config/.test(control.stderr) || existsSync(marker), 'control is affected');
  rmSync(marker, { force: true });
  const treated = await archiveOriginal({ ...base(staging(), `http://127.0.0.1:${port}/small.mp4`, {}, { extraArgs: ['-v'] }), ytDlpPath: path.join(exeDir, 'yt-dlp.exe') });
  assert.ok(!/Portable config/.test(treated.stderrTail));
  assert.ok(!existsSync(marker));
  assert.equal(treated.outcome, 'completed', treated.stderrTail);
});

// ---- 6. hostile URL strings through the real binary --------------------------------------------------------------------------------------------------------------------
test('real yt-dlp: option-injection strings inside the URL are just URL text (no exec, no extra option)', { skip: !hasYtDlp }, async () => {
  const marker = path.join(staging(), 'PWN.txt');
  for (const suffix of [`?x= --exec "cmd /c echo pwn> ${fwd(marker)}"`, '#--exec=calc', '?--exec=cmd', '?a=1&-o=/tmp/x&--cookies-from-browser=chrome', '?x=%0a--exec=calc']) {
    const dir = staging();
    const r = await archiveOriginal(base(dir, `http://127.0.0.1:${port}/small.mp4${suffix}`));
    assert.ok(!existsSync(marker), `exec ran for ${suffix}`);
    const argv = r.argv!;
    const dd = argv.lastIndexOf('--');
    assert.equal(dd, argv.length - 2);
    assert.ok(!argv.slice(0, dd).some((a) => /calc|pwn|cmd/.test(a)), 'no option carries URL text');
    assert.ok(!/User config/.test(r.stderrTail));
    console.log(`# injection ${JSON.stringify(suffix).slice(0, 60)}: outcome=${r.outcome} files=${r.files.map((f) => f.name).join(',')}`);
    assert.equal(r.outcome, 'completed', r.stderrTail);
  }
});
