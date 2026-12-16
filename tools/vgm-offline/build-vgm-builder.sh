#!/usr/bin/env bash
# Build the vendored vgm-builder (C++20 + OpenMP) with the local g++.
# Usage: bash tools/vgm-offline/build-vgm-builder.sh [outputBinaryPath]
# Default output: tools/vgm-builder/vgm-builder (git-ignored).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILDER_DIR="$(cd "$HERE/../vgm-builder" && pwd)"
OUT="${1:-$BUILDER_DIR/vgm-builder}"
CXX="${CXX:-g++}"
mkdir -p "$(dirname "$OUT")"
echo "[build-vgm-builder] CXX=$CXX $($CXX --version | head -1)"
t0=$(date +%s.%N)
"$CXX" -O3 -std=c++20 -fopenmp -Wall -Wextra "$BUILDER_DIR/main.cpp" -o "$OUT"
rc=$?
t1=$(date +%s.%N)
echo "[build-vgm-builder] rc=$rc elapsed=$(awk "BEGIN{printf \"%.2f\", $t1-$t0}")s binary=$OUT bytes=$(stat -c%s "$OUT")"
