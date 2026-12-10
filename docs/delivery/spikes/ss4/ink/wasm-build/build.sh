#!/bin/sh
# Run inside emscripten/emsdk: sh build.sh   (copy of the sources is made in the container for speed)
set -e
cd /src
rm -rf /tmp/b && mkdir /tmp/b && cd /tmp/b
START=$(date +%s)
emcmake cmake /src -DCMAKE_BUILD_TYPE=Release > /tmp/cmake.log 2>&1 || { tail -30 /tmp/cmake.log; exit 1; }
emmake make -k -j$(nproc) ink_wasm 2>&1 | tail -80
END=$(date +%s)
echo "BUILD SECONDS $((END-START))"
ls -la /tmp/b/ink_wasm.*
mkdir -p /src/out && cp /tmp/b/ink_wasm.* /src/out/
