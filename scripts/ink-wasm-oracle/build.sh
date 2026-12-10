#!/bin/sh
# Runs inside the emscripten/emsdk container with the work directory mounted at /src (see run-docker.sh).
set -e
rm -rf /tmp/b && mkdir /tmp/b && cd /tmp/b
START=$(date +%s)
emcmake cmake /src -DCMAKE_BUILD_TYPE=Release > /tmp/cmake.log 2>&1 || { tail -30 /tmp/cmake.log; exit 1; }
emmake make -k -j"$(nproc)" ink_wasm 2>&1 | tail -80
echo "BUILD SECONDS $(( $(date +%s) - START ))"
ls -la /tmp/b/ink_wasm.*
mkdir -p /src/out && cp /tmp/b/ink_wasm.wasm /src/out/ && cp /tmp/b/ink_wasm.js /src/out/ink_wasm.cjs # .cjs: the glue is CommonJS, and the repository packages are ES modules
