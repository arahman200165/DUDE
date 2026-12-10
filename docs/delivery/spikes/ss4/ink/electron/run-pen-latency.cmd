@echo off
rem Interactive pen latency harness in the repo's Electron (owner: run this with a real Windows pen).
rem   run-pen-latency.cmd                      raf drawing, empty page
rem   run-pen-latency.cmd --query "draw=immediate&dense=redraw"
rem   run-pen-latency.cmd --query "ink=1"      also try navigator.ink (delegated ink trail)
rem Needs "npm install" at the repo root once (it provides node_modules\electron).
"%~dp0..\..\..\..\..\..\node_modules\electron\dist\electron.exe" "%~dp0main.cjs" %*
