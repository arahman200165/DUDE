set -u
export HOME=/home/dude npm_config_cache=/tmp/npmcache
cd /work
echo "== user: $(id) home=$(node -p 'require("os").homedir()')"
echo "== D. canvas-free scanned-page extraction: node_modules/@napi-rs removed first"
rm -rf node_modules/@napi-rs; ls node_modules/@napi-rs 2>&1 | head -1
node pdf/image-extract-ocr.mjs samples/scan-letter-300.pdf 2>&1 | tail -2
echo "== E. @napi-rs/canvas (musl) as a side folder, worker env has no HOME"
unset HOME
SPIKE_NATIVE_DIR=/work/native node tess/try-render-bundle.mjs node bundle/spike-hub.cjs 2>&1 | cut -c1-300
echo "== G. OCR text sanity from the bundle in the container (first 60 chars)"; 
