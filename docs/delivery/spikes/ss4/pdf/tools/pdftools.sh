#!/bin/sh
# Run a tool from the ss4-pdftools image (qpdf, mutool, pdftoppm) with the spike folder mounted at /w.
# usage: tools/pdftools.sh qpdf --check fixtures/text.pdf     (paths relative to the spike folder)
cd "$(dirname "$0")/.." || exit 1
MSYS_NO_PATHCONV=1 docker run --rm -v "$(pwd -W 2>/dev/null || pwd):/w" -w /w ss4-pdftools "$@"
