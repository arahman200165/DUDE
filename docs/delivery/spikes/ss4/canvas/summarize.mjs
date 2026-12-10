// node summarize.mjs results/x.json  -> per-scenario median over runs
import { readFileSync } from 'node:fs';
const r = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const names = r.runs[0].scenarios.map((s) => s.scenario);
console.log(process.argv[2], 'load before runs:', r.runs.map((x) => x.cpuLoadBefore).join('/'), '%');
console.log('scenario'.padEnd(22), 'fpsAvg', 'medFrame', 'p95', 'p99', 'drop%', 'workP95', 'workMax', 'raster', 'missF', 'dom', 'heapMB', 'tileMB');
for (const n of names) {
  const rows = r.runs.map((x) => x.scenarios.find((s) => s.scenario === n));
  const m = (k) => +med(rows.map((s) => s[k])).toFixed(2);
  console.log(n.padEnd(22), String(m('fpsAvg')).padEnd(6), String(m('frameMsMedian')).padEnd(8), String(m('frameMsP95')).padEnd(5), String(m('frameMsP99')).padEnd(5), String(m('droppedPct')).padEnd(5), String(m('workMsP95')).padEnd(7), String(m('workMsMax')).padEnd(7), String(m('tilesRastered')).padEnd(6), String(m('framesWithMissingTiles')).padEnd(5), String(m('maxDomNodes')).padEnd(4), m('jsHeapMB'), m('tileCacheMB'));
}
