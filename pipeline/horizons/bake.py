#!/usr/bin/env python3
"""Bakes the horizon files for a published terrain (ADR 015).

For every terrain tile from level 2 up it writes one file: how high the
skyline stands in 23 directions at 129 places a side, every fourth sample
of the tile. The page reads these to draw ground in the shade of other
ground, and the scoring job to count hours of sun.

  1. Read the terrain's level 2, samples 4 m apart, into one grid of the
     whole range. That is 1,464 tiles for the Wasatch box, read through the
     tile Worker or from a folder.
  2. Keep every second sample of it four times over, which gives the grids
     at 8, 16, 32 and 64 m that the walk reads further out. The pyramid's
     own coarser levels are made the same way.
  3. From each place 16 m apart, walk toward each direction and keep the
     steepest line of sight (walk.py).
  4. Cut the skylines into one file a tile. A level 2 tile takes the places
     16 m apart that lie on it. A tile of a level above takes every second,
     fourth, eighth place and so on: the same skylines, further apart.
  5. Pack and compress each file, read it back, and compare.
  6. Write the manifest and the report.

Run from the repository root. It needs numpy, brotli and numba:

    python -m venv .venv && .venv/bin/pip install -r pipeline/horizons/requirements.txt
    .venv/bin/python pipeline/horizons/bake.py --version wasatch-2-1 \
        --terrain https://facet-tiles.carsonbentley7.workers.dev/terrain/wasatch-2/

Output: pipeline/horizons/data/horizons/<version>/, the manifest, the report
and the files. Every read through the Worker counts against its free
allowance of requests a day (docs/architecture/pipelines/free-tier-budget.md).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "resorts"))
sys.path.insert(0, str(HERE.parent / "pyramid"))

import codec  # noqa: E402
import horizon_file  # noqa: E402
from terrain import Terrain, unpacked  # noqa: E402
from walk import ANGLE_STEP, BEARING_STEP, DIRECTIONS, FIRST_BEARING, STEP_SHARE, Ladder, skylines  # noqa: E402

FORMAT = "facet-horizons/1"
# The finest terrain level that has horizon files, and the level the walk reads.
FIRST_LEVEL = 2
# A file's places are every fourth sample of its tile: 129 a side for the
# published terrain, whose tiles have 513 samples a side.
EVERY = 4
# The walk reads the terrain's levels from FIRST_LEVEL to this one.
COARSEST_READ = 6
BROTLI_QUALITY = 11
# Places are walked a band of rows at a time, so a long bake says how far it is.
BAND_ROWS = 256


def assemble(terrain: Terrain, threads: int = 8, say=print) -> tuple[np.ndarray, int, int]:
    """The terrain's level as one grid, NaN where there is no ground.

    Returns the grid and the column and row of the tile its first sample
    belongs to. The grid covers whole tiles: every tile the manifest lists.
    """
    cells = terrain.cells
    columns = [column for column, _ in terrain.listed]
    rows = [row for _, row in terrain.listed]
    column0, row0 = min(columns), min(rows)
    wide, tall = max(columns) - column0 + 1, max(rows) - row0 + 1
    grid = np.full((tall * cells + 1, wide * cells + 1), np.nan, dtype=np.float32)
    path = terrain.manifest["tilePath"].replace("{level}", str(terrain.level))

    def fetch(tile):
        column, row = tile
        data = terrain.read(path.replace("{column}", str(column)).replace("{row}", str(row)))
        return column, row, codec.decode_tile(unpacked(data))

    done = 0
    with ThreadPoolExecutor(threads) as pool:
        for column, row, heights in pool.map(fetch, sorted(terrain.listed)):
            top, left = (row - row0) * cells, (column - column0) * cells
            # Neighbors share their edge samples. Where one of them has no
            # data there, the other's is kept.
            window = grid[top : top + cells + 1, left : left + cells + 1]
            np.copyto(window, heights, where=np.isfinite(heights))
            done += 1
            if done % 200 == 0:
                say(f"  read {done:,} of {len(terrain.listed):,} tiles")
    return grid, column0, row0


def ladder_from(grid: np.ndarray, spacing: float, levels: int) -> Ladder:
    """The grid and `levels - 1` coarser ones, each every second sample of the one before."""
    ladder = Ladder()
    for level in range(levels):
        ladder.add(grid[:: 1 << level, :: 1 << level], spacing * (1 << level))
    return ladder


def walk_everywhere(grid: np.ndarray, spacing: float, say=print) -> np.ndarray:
    """Skylines at every EVERY-th sample of the grid, as uint8 [row, column, direction]."""
    ladder = ladder_from(grid, spacing, COARSEST_READ - FIRST_LEVEL + 1)
    highest = float(np.nanmax(grid))
    places = grid[::EVERY, ::EVERY]
    out = np.zeros((places.shape[0], places.shape[1], DIRECTIONS), dtype=np.uint8)
    xs = np.arange(places.shape[1], dtype=np.float64) * (spacing * EVERY)
    for top in range(0, places.shape[0], BAND_ROWS):
        band = places[top : top + BAND_ROWS]
        ys = (top + np.arange(band.shape[0], dtype=np.float64)) * (spacing * EVERY)
        found = skylines(
            ladder,
            np.tile(xs, band.shape[0]),
            np.repeat(ys, band.shape[1]),
            band.ravel(),
            highest=highest,
        )
        out[top : top + band.shape[0]] = found.reshape(band.shape[0], band.shape[1], DIRECTIONS)
        say(f"  walked {min(top + BAND_ROWS, places.shape[0]):,} of {places.shape[0]:,} rows of places")
    return out


def tile_skylines(
    everywhere: np.ndarray, places: int, level: int, column: int, row: int, column0: int, row0: int
) -> np.ndarray:
    """One tile's skylines, as uint8 [direction, row, column], cut from the grid of all places.

    `everywhere` holds the places of the tiles of FIRST_LEVEL, `places` a
    side for each, the first of which is tile (`column0`, `row0`). A tile of
    a higher level takes every 2^(level - FIRST_LEVEL)-th place. Places
    beyond the grid, which a tile of a high level can reach, get a level
    skyline.
    """
    every = 1 << (level - FIRST_LEVEL)
    span = (places - 1) * every
    top = row * span - row0 * (places - 1)
    left = column * span - column0 * (places - 1)
    out = np.zeros((places, places, everywhere.shape[2]), dtype=np.uint8)
    rows = np.arange(top, top + span + 1, every)
    columns = np.arange(left, left + span + 1, every)
    inside_rows = (rows >= 0) & (rows < everywhere.shape[0])
    inside_columns = (columns >= 0) & (columns < everywhere.shape[1])
    out[np.ix_(inside_rows, inside_columns)] = everywhere[np.ix_(rows[inside_rows], columns[inside_columns])]
    return np.ascontiguousarray(out.transpose(2, 0, 1))


def tiles_with_files(manifest: dict) -> list[tuple[int, int, int]]:
    """Every terrain tile that gets a horizon file: (level, column, row)."""
    return [
        (entry["level"], column, row)
        for entry in manifest["levels"]
        if entry["level"] >= FIRST_LEVEL
        for column, row in entry["tiles"]
    ]


def write_files(everywhere, places, tiles, column0, row0, out: Path, threads: int, say=print) -> dict[int, list[int]]:
    """Writes each tile's file, reads it back and compares. Returns the sizes by level."""
    import brotli

    def write(tile):
        level, column, row = tile
        cut = tile_skylines(everywhere, places, level, column, row, column0, row0)
        packed = horizon_file.encode(cut, FIRST_BEARING, BEARING_STEP, ANGLE_STEP)
        path = out / str(level) / str(column) / f"{row}.bin"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(brotli.compress(packed, quality=BROTLI_QUALITY))
        if not np.array_equal(horizon_file.decode(brotli.decompress(path.read_bytes())), cut):
            raise SystemExit(f"{path} does not read back as it was written")
        return level, path.stat().st_size

    sizes: dict[int, list[int]] = {}
    with ThreadPoolExecutor(threads) as pool:
        for done, (level, size) in enumerate(pool.map(write, tiles), 1):
            sizes.setdefault(level, []).append(size)
            if done % 200 == 0:
                say(f"  wrote {done:,} of {len(tiles):,} files")
    return sizes


def hash_files(out: Path, tiles) -> str:
    """One hash over every file, in the order the terrain's manifest lists the tiles."""
    digest = hashlib.sha256()
    for level, column, row in tiles:
        digest.update((out / str(level) / str(column) / f"{row}.bin").read_bytes())
    return digest.hexdigest()


def bake(terrain_base: str, version: str, out: Path, threads: int = 8, say=print) -> tuple[dict, dict]:
    """Bakes every file for one terrain into `out`. Returns the manifest and the report."""
    out.mkdir(parents=True, exist_ok=True)
    seconds = {}
    started = time.perf_counter()
    terrain = Terrain(terrain_base, level=FIRST_LEVEL)
    say(f"Reading level {FIRST_LEVEL} of {terrain.manifest['version']}: {len(terrain.listed):,} tiles")
    grid, column0, row0 = assemble(terrain, threads, say)
    seconds["read"] = time.perf_counter() - started

    started = time.perf_counter()
    a_side = terrain.cells // EVERY + 1
    places = (grid.shape[0] - 1) // EVERY + 1, (grid.shape[1] - 1) // EVERY + 1
    with_ground = int(np.isfinite(grid[::EVERY, ::EVERY]).sum())
    say(f"Walking from {places[0] * places[1]:,} places, {with_ground:,} of them on ground")
    everywhere = walk_everywhere(grid, terrain.spacing, say)
    seconds["walk"] = time.perf_counter() - started
    del grid

    started = time.perf_counter()
    tiles = tiles_with_files(terrain.manifest)
    say(f"Writing {len(tiles):,} files")
    sizes = write_files(everywhere, a_side, tiles, column0, row0, out, threads, say)
    seconds["write"] = time.perf_counter() - started

    levels = [
        {
            "level": level,
            "placesApart": int(terrain.spacing) * EVERY << (level - FIRST_LEVEL),
            "tileCount": len(sizes[level]),
            "bytes": sum(sizes[level]),
        }
        for level in sorted(sizes)
    ]
    manifest = {
        "format": FORMAT,
        "version": version,
        "description": "Facet horizon files: the skyline around each place, for shadows and hours of sun."
        " The decision is ADR 015 (docs/adr/015-shadows-from-horizon-maps.md) and the file is described in"
        " docs/architecture/pipelines/horizons.md.",
        "terrain": {
            "version": terrain.manifest["version"],
            "tilesSha256": terrain.manifest.get("tilesSha256"),
            "what": "The terrain these skylines were walked over. Every tile its manifest lists from"
            f" level {FIRST_LEVEL} up has a file here, at the same level, column and row.",
        },
        "firstLevel": FIRST_LEVEL,
        "tilePath": "{level}/{column}/{row}.bin",
        "encoding": horizon_file.MAGIC.decode(),
        "contentEncoding": "br",
        "placesASide": a_side,
        "directions": DIRECTIONS,
        "firstBearing": FIRST_BEARING,
        "bearingStep": BEARING_STEP,
        "bearingsFrom": "Grid north, clockwise, in degrees.",
        "angleStep": ANGLE_STEP,
        "walk": {
            "levelsRead": list(range(FIRST_LEVEL, COARSEST_READ + 1)),
            "firstStepMeters": 1,
            "stepShare": STEP_SHARE,
        },
        "levels": levels,
        "tilesSha256": hash_files(out, tiles),
    }
    # No clock time goes in the manifest, so two bakes of one terrain write the same file.
    (out / "manifest.json").write_text(json.dumps(manifest, indent=1) + "\n")

    walked = with_ground * DIRECTIONS
    histogram = np.bincount(everywhere.ravel(), minlength=256)
    report = {
        "version": version,
        "terrain": terrain.manifest["version"],
        "tilesRead": len(terrain.listed),
        "places": places[0] * places[1],
        "placesOnGround": with_ground,
        "skylinesWalked": walked,
        "seconds": {name: round(value, 1) for name, value in seconds.items()},
        "microsecondsASkyline": round(1e6 * seconds["walk"] / walked, 3),
        "files": sum(level["tileCount"] for level in levels),
        "bytes": sum(level["bytes"] for level in levels),
        "meanBytesAFile": {str(level["level"]): level["bytes"] // level["tileCount"] for level in levels},
        "skylinesOnGround": {
            "level": round(float(histogram[0] - (places[0] * places[1] - with_ground) * DIRECTIONS) / walked, 4),
            "atTheMostAByteHolds": round(float(histogram[255]) / walked, 6),
            "meanDegrees": round(float((histogram * np.arange(256)).sum()) * ANGLE_STEP / walked, 2),
        },
    }
    (out / "report.json").write_text(json.dumps(report, indent=1) + "\n")
    say(
        f"{report['files']:,} files, {report['bytes'] / 1e9:.3f} GB. Read {seconds['read']:.0f} s,"
        f" walk {seconds['walk']:.0f} s, write {seconds['write']:.0f} s. Files sha256 {manifest['tilesSha256'][:16]}"
    )
    return manifest, report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--terrain", required=True, help="the published terrain: a folder, or its address through the Worker")
    parser.add_argument("--version", required=True, help="the version folder to write, such as wasatch-2-1")
    parser.add_argument("--out", type=Path, default=HERE / "data" / "horizons")
    parser.add_argument("--threads", type=int, default=8, help="tiles read, and files written, at once")
    args = parser.parse_args()
    bake(args.terrain, args.version, args.out / args.version, args.threads)
    return 0


if __name__ == "__main__":
    sys.exit(main())
