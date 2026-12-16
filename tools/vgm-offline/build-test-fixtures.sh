#!/usr/bin/env bash
# 重新生成 @feng3d/virtual-mesh 的小型确定性 `.vgm` 测试夹具（大资产不入库）。
#
# 用法（Linux / WSL2，需 g++ C++20 + OpenMP）：
#   bash tools/vgm-offline/build-test-fixtures.sh
# 可选环境变量：
#   VGM_BUILDER=/path/to/vgm-builder   # 复用已编译的构建器；未设置且 tools/vgm-builder/vgm-builder
#                                      # 不存在时编译到临时目录（不在仓库内留下二进制产物）
#
# 行为：每个夹具连续构建两次到临时目录，逐字节比较（确定性断言），再写入
# packages/virtual-mesh/test/fixtures/，随后调用 verify-test-fixtures.mjs 核对 manifest 的
# 字节数 / sha256 与 DAG 不变量。若构建器算法变更导致 sha256 变化，需同步更新 manifest.json。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FIX="$ROOT/packages/virtual-mesh/test/fixtures"
SRC="$FIX/sources"
OUT="$FIX"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
BUILDER="${VGM_BUILDER:-}"
if [ -z "$BUILDER" ] && [ -x "$ROOT/tools/vgm-builder/vgm-builder" ]; then
  BUILDER="$ROOT/tools/vgm-builder/vgm-builder"
fi
if [ -z "$BUILDER" ]; then
  BUILDER="$STAGE/vgm-builder"
  echo "[fixtures] building vgm-builder -> $BUILDER (temporary)"
  CXX="${CXX:-g++}"
  "$CXX" -O3 -std=c++20 -fopenmp -Wall -Wextra "$ROOT/tools/vgm-builder/main.cpp" -o "$BUILDER"
fi

build_one() {
  local name="$1"; shift
  local out="$STAGE/$name"
  "$BUILDER" "$@" --out "$out" > "$STAGE/$name.log" 2>&1
  local rc=$?
  if [ $rc -ne 0 ]; then
    echo "[fixtures] FAIL build $name rc=$rc" >&2
    tail -20 "$STAGE/$name.log" >&2
    exit 1
  fi
  echo "$out"
}

build_deterministic() {
  local name="$1"; shift
  local out="$STAGE/$name"
  local out2="$STAGE/$name.run2"
  "$BUILDER" "$@" --out "$out" > "$STAGE/$name.log" 2>&1
  "$BUILDER" "$@" --out "$out2" > "$STAGE/$name.run2.log" 2>&1
  if ! cmp -s "$out" "$out2"; then
    echo "[fixtures] NON-DETERMINISTIC build: $name ($*)" >&2
    exit 1
  fi
  cp "$out" "$OUT/$name.vgm"
  echo "[fixtures] $name.vgm bytes=$(stat -c%s "$OUT/$name.vgm") sha256=$(sha256sum "$OUT/$name.vgm" | cut -d' ' -f1)"
}

# 1) 现有 cube.vgm 的源 OBJ：应与仓库既有 cube.vgm 逐字节一致（439 B / sha256 76d8adbb…）
build_deterministic cube --input "$SRC/cube.obj"
# 2) 多页 / 多 LOD / 多组：small --res 16（36 KB，4 页 / 4 LOD / 7 组 / 49 簇 / 3072 tri）
build_deterministic small_16 --preset small --res 16
# 3) 退化网格（含零面积 / 重复顶点三角形）
build_deterministic degenerate --input "$SRC/degenerate.obj"
build_deterministic all_degenerate --input "$SRC/all_degenerate.obj"
# 4) 非水密开口平面（16x16 网格 -> 512 tri）
build_deterministic nonwatertight_plane --input "$SRC/open16.obj"
# 5) 断开多组件（两块 12x12 平面 -> 576 tri；--merge-disconnected 语义）
build_deterministic two_components --input "$SRC/two_planes.obj"
build_deterministic two_components_merge --input "$SRC/two_planes.obj" --merge-disconnected
# 6) 极端尺度（1e-4 / 1e6 ）与空 OBJ
build_deterministic tiny_scale --input "$SRC/tiny_cube.obj"
build_deterministic huge_scale --input "$SRC/huge_cube.obj"
build_deterministic empty --input "$SRC/empty.obj"

node "$ROOT/tools/vgm-offline/verify-test-fixtures.mjs"
echo "[fixtures] all deterministic and verified"