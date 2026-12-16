#!/usr/bin/env bash
# One-command offline asset build: compiles vgm-builder on demand, runs it under /usr/bin/time -v,
# writes the full log, sha256 and structural verification next to the output .vgm.
#
# Usage (WSL2 Ubuntu 24.04 or Linux, from the repository root):
#   bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024 --out tools/vgm-offline/out/citadel_1024.vgm
#   bash tools/vgm-offline/build-asset.sh --preset citadel --res 128  --out tools/vgm-offline/out/citadel_128.vgm
#   bash tools/vgm-offline/build-asset.sh --input model.obj --out tools/vgm-offline/out/model.vgm
#   bash tools/vgm-offline/build-asset.sh --vmesh2 model.vmesh2 --out tools/vgm-offline/out/model.vgm
#
# Extra flags are forwarded to vgm-builder: --page-bytes <N>, --merge-disconnected.
# Environment: VGM_BUILDER (binary path, default tools/vgm-builder/vgm-builder),
#              NODE (node binary used for verification, default node).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
BUILDER="${VGM_BUILDER:-$HERE/../vgm-builder/vgm-builder}"
NODE_BIN="${NODE:-node}"

if [[ $# -eq 0 ]]; then
  echo "Usage: bash tools/vgm-offline/build-asset.sh (--preset citadel --res 1024 | --input a.obj | --vmesh2 a.vmesh2) --out <asset.vgm> [builder flags]" >&2
  exit 2
fi
OUT=""
ARGS=("$@")
for ((i = 0; i < ${#ARGS[@]}; i++)); do
  if [[ "${ARGS[$i]}" == "--out" && $((i + 1)) -lt ${#ARGS[@]} ]]; then OUT="${ARGS[$((i + 1))]}"; fi
done
if [[ -z "$OUT" ]]; then
  echo "ERROR: --out <asset.vgm> is required" >&2
  exit 2
fi
mkdir -p "$(dirname "$OUT")"
OUT_DIR="$(cd "$(dirname "$OUT")" && pwd)"
OUT_ABS="$OUT_DIR/$(basename "$OUT")"
BASE="${OUT_ABS%.vgm}"
BUILD_LOG="$BASE.build.log"
TIME_LOG="$BASE.time.log"
VERIFY_LOG="$BASE.verify.log"
SHA_LOG="$OUT_ABS.sha256"

if [[ ! -x "$BUILDER" ]]; then
  echo "[build-asset] builder not found at $BUILDER; compiling..."
  bash "$HERE/build-vgm-builder.sh" "$BUILDER" | tee "$BASE.compile.log"
fi

echo "[build-asset] builder: $BUILDER"
echo "[build-asset] output : $OUT_ABS"
echo "[build-asset] log    : $BUILD_LOG / $TIME_LOG"
t0=$(date +%s.%N)
if command -v /usr/bin/time >/dev/null 2>&1; then
  /usr/bin/time -v "$BUILDER" "${ARGS[@]}" 2> "$TIME_LOG" | tee "$BUILD_LOG"
else
  # shellcheck disable=SC2086
  { time "$BUILDER" "${ARGS[@]}" ; } 2> "$TIME_LOG" | tee "$BUILD_LOG"
fi
rc=${PIPESTATUS[0]}
t1=$(date +%s.%N)
if [[ $rc -ne 0 ]]; then
  echo "[build-asset] vgm-builder failed rc=$rc (see $BUILD_LOG / $TIME_LOG)" >&2
  exit "$rc"
fi
wall=$(awk "BEGIN{printf \"%.2f\", $t1-$t0}")
maxrss=$(grep -E 'Maximum resident set size' "$TIME_LOG" | awk '{print $NF}' || true)
echo "[build-asset] wall=${wall}s maximumResidentSetSizeKB=${maxrss:-n/a}"
sha256sum "$OUT_ABS" | tee "$SHA_LOG"
"$NODE_BIN" "$HERE/verify-vgm.mjs" "$OUT_ABS" | tee "$VERIFY_LOG"
echo "[build-asset] OK $OUT_ABS ($(stat -c%s "$OUT_ABS") bytes)"
