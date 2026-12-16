#!/usr/bin/env python3
# 修改自 webgpu-virtual-mesh（Apache-2.0，https://github.com/ericflo/webgpu-virtual-mesh，commit 563e2b04bdfeeb52ebbcc7da6d061f2a433a4167）；
# 由 feng3d 贡献者于 2026-12-16 vendor 并适配跨文件系统临时目录（临时 PNG/AVIF 置于 cacheDir 内，避免系统临时目录与仓库目录位于不同挂载点时 os.replace 跨设备失败）；详见 THIRD_PARTY_NOTICES.md。
"""
Artifact-minimized PBR Texture Compressor for `webgpu-virtual-mesh` (`dist-static/`):

Encodes active 1024x1024 PBR textures into universal BT.709 AVIF 4:4:4 (`--cicp 1/13/1`)
with zero 4:2:0 chroma subsampling artifacts and content-hashed caching in `.cache/tex-avif/`:
  - Diffuse (`_diff`):        AVIF 4:4:4, q=62, s=4  (full-res chroma, zero color bleed)
  - Mesh Normal (`_nor`):     BT.709 Cb-nulled (B = round(0.22914*R + 0.77086*G)) + AVIF 4:4:4, q=66, s=4
                              -> sets Cb === 0 identically across every pixel while preserving full-res (Nx, Ny)!
  - Floor Normal (`floor`):   Exact 3-channel RGB (shader reads .xyz) + AVIF 4:4:4, q=68, s=4
  - ARM (`_arm`):             BT.709 Cb-nulled + AVIF 4:4:4, q=58, s=4
                              -> shader only packs (AO=R, Roughness=G); Cb === 0 cuts ~60-75% with 38-45 dB RG-PSNR!

Inputs: JSON spec via stdin or argv[1] file:
  { "assetsDir": "...", "cacheDir": "...", "items": [{ "file": "cs_cliff_02_nor.jpg", "kind": "nor_xy" | "nor_xyz" | "arm_xy" | "diff" }] }
Output: JSON manifest printed to stdout mapping file -> { "outPath", "mimeCode", "origBytes", "outBytes", "psnrDb", "angMeanDeg" }.
"""

import concurrent.futures
import hashlib
import json
import math
import os
import subprocess
import sys
import tempfile
import numpy as np
from PIL import Image

CODEC_VERSION = "avif444_bt709_v1"

QUALITY_BY_KIND = {
    "diff":    62,
    "nor_xy":  66,
    "nor_xyz": 68,
    "arm_xy":  58,
}


def compute_metrics(orig_arr: np.ndarray, dec_arr: np.ndarray, kind: str):
    o = orig_arr.astype(np.float64)
    d = dec_arr.astype(np.float64)
    if kind in ("nor_xy", "arm_xy"):
        mse = float(np.mean((o[..., :2] - d[..., :2]) ** 2))
    else:
        mse = float(np.mean((o - d) ** 2))
    psnr = 99.0 if mse < 1e-12 else 10.0 * math.log10((255.0 ** 2) / mse)
    ang_mean = None
    if kind in ("nor_xy", "nor_xyz"):
        def to_n(a):
            nx = a[..., 0] / 127.5 - 1.0
            ny = a[..., 1] / 127.5 - 1.0
            nz = np.sqrt(np.clip(1.0 - nx * nx - ny * ny, 1e-6, 1.0))
            return np.stack([nx, ny, nz], axis=-1)
        no = to_n(o)
        nd = to_n(d)
        ang = np.degrees(np.arccos(np.clip(np.sum(no * nd, axis=-1), -1.0, 1.0)))
        ang_mean = float(np.mean(ang))
    return round(psnr, 2), (round(ang_mean, 2) if ang_mean is not None else None)


def compress_one(item, assets_dir: str, cache_dir: str):
    fname = item["file"]
    kind = item["kind"]
    q = QUALITY_BY_KIND[kind]
    src_path = os.path.join(assets_dir, fname)
    orig_bytes = os.path.getsize(src_path)

    with open(src_path, "rb") as f:
        src_sha = hashlib.sha256(f.read()).hexdigest()[:16]

    cache_key = f"{os.path.splitext(fname)[0]}_{kind}_q{q}_{CODEC_VERSION}_{src_sha}"
    out_avif = os.path.join(cache_dir, cache_key + ".avif")
    meta_json = os.path.join(cache_dir, cache_key + ".json")

    if os.path.exists(out_avif) and os.path.exists(meta_json):
        with open(meta_json, "r") as mf:
            cached = json.load(mf)
        cached["cached"] = True
        return fname, cached

    im = Image.open(src_path).convert("RGB")
    orig_arr = np.array(im)

    # BT.709 Cb-nulling for 2-channel data maps (UV/triplanar normal .xy and ARM .xy):
    # In BT.709 (Kr=0.2126, Kg=0.7152, Kb=0.0722), Cb = 0 identically when B = (Kr*R + Kg*G) / (1 - Kb).
    enc_arr = orig_arr
    if kind in ("nor_xy", "arm_xy"):
        enc_arr = orig_arr.copy()
        r = orig_arr[..., 0].astype(np.float64)
        g = orig_arr[..., 1].astype(np.float64)
        enc_arr[..., 2] = np.clip(np.round((0.2126 * r + 0.7152 * g) / 0.9278), 0, 255).astype(np.uint8)

    with tempfile.TemporaryDirectory(dir=cache_dir) as td:
        tmp_png = os.path.join(td, "in.png")
        tmp_avif = os.path.join(td, "out.avif")
        Image.fromarray(enc_arr).save(tmp_png, compress_level=1)
        subprocess.run(
            [
                "avifenc",
                "-q", str(q),
                "-s", "4",
                "-y", "444",
                "--cicp", "1/13/1",
                "-j", "2",
                tmp_png,
                tmp_avif,
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        out_bytes = os.path.getsize(tmp_avif)
        dec_arr = np.array(Image.open(tmp_avif).convert("RGB"))
        psnr, ang_mean = compute_metrics(orig_arr, dec_arr, kind)

        # Safety guard: only use AVIF if it actually saves bytes (otherwise fall back to original JPG)
        if out_bytes < orig_bytes:
            os.replace(tmp_avif, out_avif)
            res = {
                "outPath": out_avif,
                "mimeCode": 0,  # image/avif
                "origBytes": orig_bytes,
                "outBytes": out_bytes,
                "psnrDb": psnr,
                "angMeanDeg": ang_mean,
                "kind": kind,
                "cached": False,
            }
        else:
            res = {
                "outPath": src_path,
                "mimeCode": 2,  # image/jpeg
                "origBytes": orig_bytes,
                "outBytes": orig_bytes,
                "psnrDb": 99.0,
                "angMeanDeg": 0.0 if "nor" in kind else None,
                "kind": kind,
                "cached": False,
            }

    with open(meta_json, "w") as mf:
        json.dump(res, mf)
    return fname, res


def main():
    spec = json.load(open(sys.argv[1]) if len(sys.argv) > 1 else sys.stdin)
    assets_dir = spec["assetsDir"]
    cache_dir = spec["cacheDir"]
    items = spec["items"]
    os.makedirs(cache_dir, exist_ok=True)

    # Parallelize across CPU cores (each avifenc uses -j 2)
    workers = max(1, min(12, (os.cpu_count() or 4) // 2))
    results = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(compress_one, it, assets_dir, cache_dir) for it in items]
        for fut in concurrent.futures.as_completed(futs):
            fname, res = fut.result()
            results[fname] = res

    json.dump(results, sys.stdout)


if __name__ == "__main__":
    main()
