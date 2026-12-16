#!/usr/bin/env python3
"""Generate three tiny deterministic JPEG fixtures (diff / nor / arm) for the WTX1 + AVIF smoke test.

These are synthetic images, not third-party art: they exist only so `compress-textures.py` and the
WTX1 bundler can be exercised without downloading the VM demo world textures. Requires Pillow + numpy.

Usage: <python> tools/vgm-offline/make-test-textures.py <outDir>
"""
import os
import sys

import numpy as np
from PIL import Image


def main():
    out_dir = sys.argv[1] if len(sys.argv) > 1 else "tools/vgm-offline/out/test-textures"
    os.makedirs(out_dir, exist_ok=True)
    w = h = 256
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    u = xx / (w - 1)
    v = yy / (h - 1)
    rng = np.random.default_rng(12345)
    ripple = 12.0 * np.sin(u * 23.0 + v * 7.0)
    noise = rng.normal(0.0, 1.5, size=(h, w))

    # Diffuse: smooth warm gradient with gentle ripple.
    diff = np.stack([
        np.clip(180 * u + 40 + ripple + noise, 0, 255),
        np.clip(120 * v + 60 + 0.5 * ripple + noise, 0, 255),
        np.clip(90 * (1.0 - u) + 50 + noise, 0, 255),
    ], axis=-1).astype(np.uint8)

    # Normal map: XY encode a smooth hemisphere-like tilt field (128 = flat).
    nx = 0.55 * np.sin(u * 9.0) + 0.15 * np.cos(v * 11.0)
    ny = 0.55 * np.cos(v * 9.0) + 0.15 * np.sin(u * 11.0)
    nor = np.stack([
        np.clip(128 + 127 * nx + noise, 0, 255),
        np.clip(128 + 127 * ny + noise, 0, 255),
        np.clip(128 + 20 * np.sin((u + v) * 17.0) + noise, 0, 255),
    ], axis=-1).astype(np.uint8)

    # ARM: R=AO, G=roughness (smooth bands).
    arm = np.stack([
        np.clip(210 - 40 * u + noise, 0, 255),
        np.clip(150 + 60 * np.sin(v * 15.0) + noise, 0, 255),
        np.clip(60 + 20 * u + noise, 0, 255),
    ], axis=-1).astype(np.uint8)

    for name, arr in (("test_diff.jpg", diff), ("test_nor.jpg", nor), ("test_arm.jpg", arm)):
        p = os.path.join(out_dir, name)
        Image.fromarray(arr).save(p, quality=95, subsampling=0)
        print(f"{p} {os.path.getsize(p)} bytes")


if __name__ == "__main__":
    main()
