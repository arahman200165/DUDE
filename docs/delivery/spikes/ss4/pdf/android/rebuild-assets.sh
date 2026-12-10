#!/bin/sh
# Rebuild both viewer HTML assets into the spike app copy (.ss4pdf/mobile).
V="$(cd "$(dirname "$0")" && pwd -W)/viewer"
A=C:/Projects/DUDE/.ss4pdf/mobile/assets/savesphere-pdf
OUT=$A/index.html node "$V/build.mjs" && OUT=$A/index-intercept.html CONNECT_SRC="https://pdf-blob.invalid" node "$V/build.mjs"
