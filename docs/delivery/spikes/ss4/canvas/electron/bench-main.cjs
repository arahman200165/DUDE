// Electron (repo version) bench launcher:  electron.exe electron/bench-main.cjs [--runs 3] [--throttle 4] [--only a,b] [--out results/electron.json]
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const runs = Number(flag('--runs', '3'));
const uncapped = args.includes('--uncapped');
const throttle = Number(flag('--throttle', '1'));
const only = (flag('--only', '') || '').split(',').filter(Boolean);
const out = path.resolve(__dirname, '..', flag('--out', `results/electron${uncapped ? '-uncapped' : ''}${throttle > 1 ? `-throttle${throttle}x` : ''}.json`));
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('enable-precise-memory-info');
if (uncapped) { app.commandLine.appendSwitch('disable-gpu-vsync'); app.commandLine.appendSwitch('disable-frame-rate-limit'); }
const cpuLoad = () => new Promise((r) => { const a = os.cpus(); setTimeout(() => { const b = os.cpus(); let idle = 0, tot = 0; a.forEach((c, i) => { for (const k in c.times) { const d = b[i].times[k] - c.times[k]; tot += d; if (k === 'idle') idle += d; } }); r(+(100 * (1 - idle / tot)).toFixed(1)); }, 500); });

(async () => {
  await app.whenReady();
  const win = new BrowserWindow({ width: 1620, height: 920, useContentSize: true, show: true, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  await win.loadFile(path.join(__dirname, '..', 'out', 'bench.html'));
  const wc = win.webContents;
  wc.debugger.attach('1.3');
  if (throttle > 1) await wc.debugger.sendCommand('Emulation.setCPUThrottlingRate', { rate: throttle });
  win.focus();
  const ev = (code) => wc.executeJavaScript(code, true);
  const info = await ev('window.__bench.init()');
  const result = { when: new Date().toISOString(), uncapped, electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, throttle, gpuFeatures: app.getGPUFeatureStatus(), host: { cpus: os.cpus().length, model: os.cpus()[0].model, platform: process.platform + ' ' + os.release() }, init: info, micro: await ev('window.__bench.micro()'), coldFit: await ev('window.__bench.coldFit()'), runs: [] };
  const all = await ev('window.__bench.scenarios');
  const names = all.filter((n) => !only.length || only.includes(n));
  for (let r = 0; r < runs; r++) {
    const row = { run: r + 1, cpuLoadBefore: await cpuLoad(), scenarios: [] };
    for (const n of names) {
      const res = await ev(`window.__bench.run(${JSON.stringify(n)}, '')`);
      row.scenarios.push(res);
      console.log(`run ${r + 1} ${n}: ${res.fpsAvg} fps avg, median ${res.frameMsMedian} ms, p95 ${res.frameMsP95} ms, dropped ${res.dropped25ms}, work p95 ${res.workMsP95} ms`);
    }
    row.processMemoryMB = app.getAppMetrics().map((m) => ({ type: m.type, workingSetMB: +(m.memory.workingSetSize / 1024).toFixed(0), privateMB: +((m.memory.privateBytes ?? 0) / 1024).toFixed(0) }));
    result.runs.push(row);
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
  console.log('wrote', out);
  app.quit();
})().catch((e) => { console.error(e); app.exit(1); });
