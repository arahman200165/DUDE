set -u
export HOME=/tmp npm_config_cache=/tmp/npmcache
cd /work
echo "== env"; node -v; uname -m; cat /etc/os-release | head -2; id -u; ldd --version 2>&1 | head -1
echo "== npm install (pdfjs-dist, tesseract.js-core only)"; npm install --no-audit --no-fund --ignore-scripts 2>&1 | tail -1
echo "== A. dev layout: worker from node_modules, heap 256, fast model"; node tess/try1.mjs 2>&1 | cut -c1-260
echo "== B. esbuild bundle run by node (the Docker Hub shape: node <bundle> --internal-worker tess), model embedded in the bundle"; node tess/try-bundle.mjs node bundle/spike-hub.cjs 2>&1 | cut -c1-260
echo "== C. wasm memory cap"; node tess/try-wasmcap.mjs 2>&1 | cut -c1-200
echo "== D. canvas-free scanned-page extraction (pdfjs-dist only; @napi-rs/canvas is NOT installed)"; ls node_modules/@napi-rs 2>&1 | head -1; node pdf/image-extract-ocr.mjs samples/scan-letter-300.pdf 2>&1 | tail -2
echo "== E. @napi-rs/canvas on musl as a side folder"; mkdir -p native && (cd native && npm init -y >/dev/null && npm install --no-audit --no-fund @napi-rs/canvas@1.2.1 2>&1 | tail -1; ls node_modules/@napi-rs; du -sh node_modules/@napi-rs/*)
SPIKE_NATIVE_DIR=/work/native node tess/try-render-bundle.mjs node bundle/spike-hub.cjs 2>&1 | cut -c1-300
echo "== F. memory-limit check: container --memory 512m is in force"; cat /sys/fs/cgroup/memory.max 2>/dev/null
