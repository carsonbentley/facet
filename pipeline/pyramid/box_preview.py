#!/usr/bin/env python3
"""Draws the whole box as shaded relief, tinted by when each part was flown.

box.py keeps every 16th sample of the area it builds, with the survey that
supplied it, in data/work/<version>/overview.npz. This draws that grid, so
the whole build can be looked at in one picture: where each survey's ground
is, where the joins run, and where nothing was flown (red).

    .venv/bin/python pipeline/pyramid/box_preview.py pipeline/pyramid/data/work/wasatch-1 box.jpg
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
SOURCES = HERE.parent / "sources" / "wasatch.json"
KEPT_SPACING = 16  # meters between the samples box.py keeps

# One tint per flight year. Surveys of one year were flown to one standard.
TINTS = {
    2023: (1.0, 0.92, 0.78),  # tan
    2020: (0.80, 0.90, 1.0),  # blue
    2018: (0.82, 1.0, 0.84),  # green
    2016: (0.93, 0.85, 1.0),  # violet
    2013: (1.0, 0.84, 0.88),  # pink
}
NO_SOURCE_COLOR = (200, 30, 30)
SUN_AZIMUTH, SUN_ELEVATION = np.radians(315), np.radians(40)  # from the north-west
LONGEST_SIDE = 2400  # pixels


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    work, out = Path(sys.argv[1]), Path(sys.argv[2])
    with np.load(work / "overview.npz") as kept:
        heights, priority = kept["heights"].astype(np.float64), kept["priority"]

    north, east = np.gradient(heights, KEPT_SPACING)
    slope = np.arctan(np.hypot(east, north))
    aspect = np.arctan2(-east, north)
    shade = np.sin(SUN_ELEVATION) * np.cos(slope) + np.cos(SUN_ELEVATION) * np.sin(slope) * np.cos(
        SUN_AZIMUTH - aspect
    )
    gray = np.nan_to_num(np.clip(shade, 0, 1), nan=0.75) * 255

    picture = np.zeros((*heights.shape, 3), dtype=np.uint8)
    picture[priority == 0] = NO_SOURCE_COLOR
    for project in json.loads(SOURCES.read_text())["projects"]:
        here = priority == project["priority"]
        # The 2013 to 2014 surveys began in 2013, and so on: tint by the first flight.
        year = int(project["flown"][0][:4])
        tint = TINTS[max(known for known in TINTS if known <= year)]
        picture[here] = (gray[here, None] * np.array(tint)).astype(np.uint8)

    step = max(1, int(np.ceil(max(heights.shape) / LONGEST_SIDE)))
    Image.fromarray(picture[::step, ::step]).save(out, quality=85)
    print(f"Wrote {out}, one pixel per {step * KEPT_SPACING} m")


if __name__ == "__main__":
    main()
