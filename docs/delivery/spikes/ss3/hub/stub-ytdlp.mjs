// A stand-in for yt-dlp used ONLY to observe what archiveOriginal passes (argv, env, cwd) and to misbehave on request (STUB_MODE).
import { writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2026.01.01'); process.exit(0); }
writeFileSync(path.join(process.cwd(), 'stub-dump.json'), JSON.stringify({ argv: args, env: process.env, cwd: process.cwd() }));
const pIdx = args.indexOf('-P');
const out = pIdx >= 0 ? args[pIdx + 1] : process.cwd();
mkdirSync(out, { recursive: true });
const mode = process.env.STUB_MODE ?? 'ok';
if (mode === 'ok') { writeFileSync(path.join(out, 'video.mp4'), Buffer.alloc(1024, 1)); process.exit(0); }
if (mode === 'hang') {
  const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  writeFileSync(path.join(process.cwd(), 'grandchild.pid'), String(g.pid));
  setInterval(() => {}, 1000);
}
if (mode === 'flood') {
  const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  writeFileSync(path.join(process.cwd(), 'grandchild.pid'), String(g.pid));
  const chunk = Buffer.alloc(256 * 1024, 7);
  setInterval(() => appendFileSync(path.join(out, 'video.mp4.part'), chunk), 20);
}
