#!/bin/sh
# Variant: -Oz plus LTO. Output to /src/out-oz.
set -e
rm -rf /tmp/b2 && mkdir /tmp/b2 && cd /tmp/b2
START=$(date +%s)
emcmake cmake /src -DCMAKE_BUILD_TYPE=Release "-DINK_OPT=-Oz;-flto" > /tmp/cmake2.log 2>&1 || { tail -30 /tmp/cmake2.log; exit 1; }
emmake make -j$(nproc) ink_wasm 2>&1 | tail -5
END=$(date +%s)
echo "BUILD SECONDS $((END-START))"
ls -la /tmp/b2/ink_wasm.*
mkdir -p /src/out-oz && cp /tmp/b2/ink_wasm.* /src/out-oz/
