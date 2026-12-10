#!/bin/bash
# sequential benchmark matrix (do not run anything else CPU-heavy meanwhile)
cd "$(dirname "$0")"
EL=../../../../../node_modules/electron/dist/electron.exe
{
echo "== load before: $(date)"; tasklist | grep -ci qemu
node run-chromium.mjs --headless --throttle 4 --runs 3
node run-chromium.mjs --uncapped --runs 3
node run-chromium.mjs --uncapped --throttle 4 --runs 3
$EL electron/bench-main.cjs --uncapped --runs 3
$EL electron/bench-main.cjs --uncapped --throttle 4 --runs 3
$EL electron/bench-main.cjs --runs 3
echo "== done: $(date)"
} > results/matrix.log 2>&1
