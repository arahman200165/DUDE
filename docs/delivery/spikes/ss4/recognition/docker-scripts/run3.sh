cd /work; export HOME=/home/dude
SPIKE_NATIVE_DIR=/work/native node tess/try-render-bundle.mjs node bundle/spike-hub.cjs 2>&1 | cut -c1-300
echo "== G. OCR via bundle on the canvas-rendered page (A3 300 DPI), bundle worker, heap 256"
cat > /tmp/g.mjs <<'EOT'
import { runJob } from '/work/tess/pool-sim.mjs';
const r = await runJob({ requests: [{ id: 1, path: '/tmp/rendered-a3.png', model: 'fast' }], heapMb: 256, cmd: process.execPath, args: ['/work/bundle/spike-hub.cjs', '--internal-worker', 'tess'], extraEnv: { SPIKE_MODEL_MODE: 'embedded' } });
const x = r.results[0]; console.log(JSON.stringify({ ok: x.ok, conf: x.conf, words: x.words, rec: Math.round(x.recognizeMs), peakRss: x.peakRssMB, text: x.text.slice(0, 70) }));
EOT
node /tmp/g.mjs
