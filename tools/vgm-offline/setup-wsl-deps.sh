#!/usr/bin/env bash
# Install the Python + AVIF dependencies needed by tools/vgm-offline/compress-textures.py in WSL2/Ubuntu.
# Tested on WSL2 Ubuntu 24.04.5 with Python 3.12.3 (system python3), Node 22 for pack-static-min.mjs,
# g++ 13.3.0 for vgm-builder (installed separately).
#
# Usage: bash tools/vgm-offline/setup-wsl-deps.sh
# Environment overrides: VENV_DIR (default /opt/ci/vgm-py), PIP_INDEX_URL (default Aliyun PyPI mirror).
set -euo pipefail
VENV_DIR="${VENV_DIR:-/opt/ci/vgm-py}"
PIP_INDEX_URL="${PIP_INDEX_URL:-https://mirrors.aliyun.com/pypi/simple/}"
PIP_TRUSTED_HOST="${PIP_TRUSTED_HOST:-mirrors.aliyun.com}"

echo "[setup-wsl-deps] installing apt packages (libavif-bin avifenc, python3-venv, python3-pip)..."
if command -v apt-get >/dev/null 2>&1; then
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libavif-bin python3-venv python3-pip
fi
echo "[setup-wsl-deps] avifenc: $(avifenc --version 2>&1 | head -1)"

rm -rf "$VENV_DIR"
python3 -m venv "$VENV_DIR"
"$VENV_DIR/bin/pip" install --upgrade pip -i "$PIP_INDEX_URL" --trusted-host "$PIP_TRUSTED_HOST"
"$VENV_DIR/bin/pip" install pillow pillow-avif-plugin numpy -i "$PIP_INDEX_URL" --trusted-host "$PIP_TRUSTED_HOST"

echo "[setup-wsl-deps] versions:"
"$VENV_DIR/bin/python" --version
"$VENV_DIR/bin/pip" list --format=freeze | grep -iE '^(pillow|pillow-avif-plugin|numpy|pip)='
"$VENV_DIR/bin/python" - <<'PY'
import PIL, numpy
from PIL import features
print(f"PIL {PIL.__version__} numpy {numpy.__version__} avif_feature={features.check('avif')}")
import pillow_avif
print("pillow_avif", getattr(pillow_avif, "__version__", "?"))
PY
echo "[setup-wsl-deps] OK -> $VENV_DIR/bin/python"
