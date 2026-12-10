#!/bin/sh
# Builds the google/ink stroke core to WASM in the emscripten/emsdk image (about 45 s once the sources are cloned).
# Output: .work/out/ink_wasm.cjs and .work/out/ink_wasm.wasm. Nothing is committed and nothing is shipped.
#
# The sources are cloned at pinned commits into .work/ (git-ignored). To reuse existing clones, set
# INK_ORACLE_SOURCES to a directory that holds ink/, abseil/ and libtess2/.
set -e
cd "$(dirname "$0")"
W=.work
mkdir -p "$W"
clone() { # url dir commit
  if [ -n "$INK_ORACLE_SOURCES" ]; then
    [ -d "$W/$2" ] || cp -r "$INK_ORACLE_SOURCES/$2" "$W/$2"
    return
  fi
  [ -d "$W/$2/.git" ] || git clone --quiet "$1" "$W/$2"
  git -C "$W/$2" checkout --quiet "$3"
}
# google/ink at HEAD of 2026-12-10 (the stock brushes are C++ there; at the jetpack-1.0.0 tag they are Kotlin). Re-run the diff on every androidx.ink upgrade.
clone https://github.com/google/ink ink cee9a3d565ea8b002c82a1111c4a7c3d8305ed08
clone https://github.com/abseil/abseil-cpp abseil 1e3b29b42eca703f67d6b483b644f8d6cab77c08
clone https://github.com/memononen/libtess2 libtess2 8dbd6483e920311a58c9af10a10beb278efebc36
cp CMakeLists.txt ink_wasm.cc build.sh "$W/"
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W 2>/dev/null || pwd)/$W:/src" emscripten/emsdk:latest sh /src/build.sh
