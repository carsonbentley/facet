#!/usr/bin/env python3
"""Draws a mosaic as a shaded picture, tinted by which project supplied each sample.

A step at a join between two surveys shows up in shading long before it
shows in numbers, so this is the quick way to look at what mosaic.py built.

    .venv/bin/python pipeline/mosaic/preview.py pipeline/mosaic/data/alta-seam preview.png
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import rasterio
from PIL import Image

# One tint per project number, cycling. Number 0, no source, is drawn red.
TINTS = [(1.0, 0.92, 0.8), (0.82, 0.92, 1.0), (0.85, 1.0, 0.85), (1.0, 0.85, 0.95)]
SUN_AZIMUTH, SUN_ELEVATION = np.radians(315), np.radians(40)  # from the north-west
LONGEST_SIDE = 1000  # pixels


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    folder, out = Path(sys.argv[1]), Path(sys.argv[2])
    with rasterio.open(folder / "heights.tif") as source:
        heights = source.read(1, masked=True).astype(np.float64).filled(np.nan)
    with rasterio.open(folder / "provenance.tif") as source:
        provenance = source.read(1)

    north, east = np.gradient(heights)
    slope = np.arctan(np.hypot(east, north))
    aspect = np.arctan2(-east, north)
    shade = np.sin(SUN_ELEVATION) * np.cos(slope) + np.cos(SUN_ELEVATION) * np.sin(slope) * np.cos(
        SUN_AZIMUTH - aspect
    )
    gray = np.nan_to_num(np.clip(shade, 0, 1)) * 255
    picture = np.zeros((*heights.shape, 3), dtype=np.uint8)
    for number in np.unique(provenance):
        here = provenance == number
        if number == 0:
            picture[here] = (200, 30, 30)
        else:
            tint = TINTS[(number - 1) % len(TINTS)]
            picture[here] = (gray[here, None] * np.array(tint)).astype(np.uint8)

    step = max(1, int(np.ceil(max(heights.shape) / LONGEST_SIDE)))
    Image.fromarray(picture[::step, ::step]).save(out)
    print(f"Wrote {out}")


if __name__ == "__main__":
    main()
