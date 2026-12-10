#!/bin/sh
# From docs/delivery/spikes/ss4/ink: sh wasm-build/run-docker.sh   (needs wasm-build/{ink,abseil,libtess2} clones, see RESULTS_A.md)
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W 2>/dev/null || pwd)/wasm-build:/src" emscripten/emsdk:latest sh /src/build.sh
