#!/usr/bin/env bash
# Install the Python + AVIF dependencies needed by tools/vgm-offline/compress-textures.py in WSL2/Ubuntu.
# Tested on WSL2 Ubuntu 24.04.5 with Python 3.12.3 (system python3), Node 22 for pack-static-min.mjs,
# g++ 13.3.0 for vgm-builder (installed separately).
#
# Usage:
#   sudo bash tools/vgm-offline/setup-wsl-deps.sh
#   VENV_DIR="$HOME/.venvs/vgm-py" bash tools/vgm-offline/setup-wsl-deps.sh
#   (if apt packages are still missing when running as a normal user, re-run once with sudo, e.g.
#    sudo env VENV_DIR="$HOME/.venvs/vgm-py" bash tools/vgm-offline/setup-wsl-deps.sh)
#
# Environment overrides:
#   VENV_DIR        virtualenv directory (default /opt/ci/vgm-py; use e.g. "$HOME/.venvs/vgm-py")
#   PIP_INDEX_URL   PyPI index (default Aliyun mirror)
#   PIP_TRUSTED_HOST trusted host for PIP_INDEX_URL (default mirrors.aliyun.com)
#
# In docs, pass the resulting interpreter to the optional WTX1 step as:
#   node tools/vgm-offline/pack-static-min.mjs ... --python "$VENV_DIR/bin/python"
set -euo pipefail
VENV_DIR="${VENV_DIR:-/opt/ci/vgm-py}"
PIP_INDEX_URL="${PIP_INDEX_URL:-https://mirrors.aliyun.com/pypi/simple/}"
PIP_TRUSTED_HOST="${PIP_TRUSTED_HOST:-mirrors.aliyun.com}"

need_apt=0
if ! command -v avifenc >/dev/null 2>&1; then need_apt=1; fi
if ! python3 -c 'import ensurepip' >/dev/null 2>&1; then need_apt=1; fi

if [[ "$need_apt" == "1" ]]; then
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    echo "[setup-wsl-deps] ERROR: apt packages are missing (need libavif-bin / python3-venv / python3-pip)." >&2
    echo "[setup-wsl-deps] Re-run with sudo: sudo bash tools/vgm-offline/setup-wsl-deps.sh" >&2
    echo "[setup-wsl-deps] Or keep a user-local venv: sudo env VENV_DIR=\"$HOME/.venvs/vgm-py\" bash tools/vgm-offline/setup-wsl-deps.sh" >&2
    exit 1
  fi
  if command -v apt-get >/dev/null 2>&1; then
    echo "[setup-wsl-deps] installing apt packages (libavif-bin avifenc, python3-venv, python3-pip)..."
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libavif-bin python3-venv python3-pip
  fi
else
  echo "[setup-wsl-deps] apt packages already present (avifenc + python3 ensurepip); skipping apt-get."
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
