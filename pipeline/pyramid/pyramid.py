#!/usr/bin/env python3
"""Pyramid stage: cut an area's mosaic into the published terrain tiles.

This is the second stage of the terrain pipeline. For a rectangle of the
Wasatch box it

  1. widens the rectangle to whole level-0 tiles,
  2. runs the mosaic stage for it (pipeline/mosaic),
  3. cuts every level of the quadtree from that mosaic, level 0 at 1 m up
     to level 8, where one tile holds the whole box. A coarser level keeps
     every second sample of the level below,
  4. packs each tile in the format of ADR 010 and compresses it with brotli,
  5. writes the manifest the client reads first,
  6. reads every tile back from disk, decodes it and compares it with the
     mosaic, and stops if any height is off by more than half a step.

Output goes to pipeline/pyramid/data/terrain/<version>/, laid out as it
will be on the storage host:

    manifest.json
    <level>/<column>/<row>.bin

Each .bin is brotli-compressed and is meant to be served with
"Content-Encoding: br", so the browser hands page code the tile bytes
codec.py describes. A host that cannot send that header (GitHub Pages) gets
"--compression gzip" instead: the fallback of ADR 010, which page code
undoes itself.

Run from the repository root. With no arguments it builds the Alta test
area:

    python -m venv .venv && .venv/bin/pip install -r pipeline/pyramid/requirements.txt
    .venv/bin/python pipeline/pyramid/pyramid.py

Running it again writes byte-identical files.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

import brotli
import numpy as np

import grid
from codec import ReliefTooLarge, decode_tile, encode_tile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "mosaic"))
import mosaic  # noqa: E402  (the mosaic stage, one folder over)

FORMAT = "facet-terrain/1"
SAMPLE_LEVEL = 5


# The manifest's "contentEncoding" for each way of compressing a tile.
COMPRESSIONS = ("br", "gzip")


def compress(tile: bytes, compression: str = "br") -> bytes:
    """Brotli or gzip at its highest setting. The output depends only on the input."""
    if compression == "br":
        return brotli.compress(tile, quality=11, lgwin=22)
    if compression == "gzip":
        # mtime=0 keeps the clock out of the gzip header, so reruns match.
        return gzip.compress(tile, compresslevel=9, mtime=0)
    raise ValueError(f"unknown compression: {compression}")


def decompress(packed: bytes, compression: str) -> bytes:
    return brotli.decompress(packed) if compression == "br" else gzip.decompress(packed)


def expected_tile(heights: np.ndarray, row0: int, column0: int, level: int, column: int, row: int):
    """What a tile should hold, read straight from the mosaic: NaN outside it."""
    stride = 1 << level
    rows = (row * grid.TILE_CELLS + np.arange(grid.TILE_SAMPLES)) * stride - row0
    columns = (column * grid.TILE_CELLS + np.arange(grid.TILE_SAMPLES)) * stride - column0
    inside_rows = (rows >= 0) & (rows < heights.shape[0])
    inside_columns = (columns >= 0) & (columns < heights.shape[1])
    expected = np.full((grid.TILE_SAMPLES, grid.TILE_SAMPLES), np.nan, dtype=np.float32)
    expected[np.ix_(inside_rows, inside_columns)] = heights[
        np.ix_(rows[inside_rows], columns[inside_columns])
    ]
    return expected


def check_tile(path: Path, compression: str, expected: np.ndarray, step: float) -> float:
    """Reads one tile back from disk and compares it with what it should hold.

    The tile must have data exactly where `expected` does, and every height
    must be within half a step. Returns the largest error, in meters.
    """
    decoded = decode_tile(decompress(path.read_bytes(), compression))
    if not np.array_equal(np.isnan(decoded), np.isnan(expected)):
        raise SystemExit(f"{path} has data in different places than the mosaic")
    error = float(np.nanmax(np.abs(decoded.astype(np.float64) - expected)))
    # Half a step, plus what a float32 can hold at these heights.
    if error > step / 2 + 3e-4:
        raise SystemExit(f"{path} is off by {error:.4f} m")
    return error


def verify(out: Path, manifest: dict, heights: np.ndarray, row0: int, column0: int) -> float:
    """Reads every tile back from disk and compares it with the mosaic.

    Returns the largest error found, in meters.
    """
    worst = 0.0
    for level in manifest["levels"]:
        for column, row in level["tiles"]:
            path = out / str(level["level"]) / str(column) / f"{row}.bin"
            expected = expected_tile(heights, row0, column0, level["level"], column, row)
            worst = max(
                worst, check_tile(path, manifest["contentEncoding"], expected, level["step"])
            )
    return worst


def write_sample(out: Path, manifest: dict, heights: np.ndarray, row0: int, column0: int) -> None:
    """Writes sample.json: one small tile's name and what it must decode to.

    A second decoder, written in JavaScript (client/test/terrain-tile.test.mjs),
    checks itself against this file, so the format has two independent
    readers that must agree. The level-5 tile is used because it is small
    enough to commit beside the manifest.
    """
    level = next(level for level in manifest["levels"] if level["level"] == SAMPLE_LEVEL)
    column, row = level["tiles"][0]
    expected = expected_tile(heights, row0, column0, SAMPLE_LEVEL, column, row)
    has_data = np.isfinite(expected)
    rows, columns = np.nonzero(has_data)
    picks = np.linspace(0, rows.size - 1, 24).astype(int)
    sample = {
        "tile": f"{SAMPLE_LEVEL}/{column}/{row}.bin",
        "level": SAMPLE_LEVEL,
        "step": level["step"],
        "samplesWithData": int(has_data.sum()),
        "minHeight": round(float(np.nanmin(expected)), 3),
        "maxHeight": round(float(np.nanmax(expected)), 3),
        "mosaicHeights": [
            {"row": int(r), "column": int(c), "height": round(float(expected[r, c]), 3)}
            for r, c in zip(rows[picks], columns[picks])
        ],
    }
    (out / "sample.json").write_text(json.dumps(sample, indent=2) + "\n")


def write_manifest(
    out: Path,
    *,
    version: str,
    compression: str,
    built: dict,
    min_height: float,
    max_height: float,
    sources: list[dict],
    tiles_sha256: str,
    levels: list[dict],
) -> dict:
    """Writes manifest.json, the file the client reads first, and returns it."""
    manifest = {
        "format": FORMAT,
        "version": version,
        "description": (
            "Facet terrain pyramid. Tile addressing and encoding are in ADR 010"
            " (docs/adr/010-tile-addressing-and-encoding.md)."
        ),
        "crs": "EPSG:26912",
        "units": "m",
        "verticalDatum": "NAVD88",
        "origin": {
            "easting": grid.ORIGIN_EASTING,
            "northing": grid.ORIGIN_NORTHING,
            "what": "The center of the north-west sample. Columns count east, rows count south.",
        },
        "tileSamples": grid.TILE_SAMPLES,
        "tilePath": "{level}/{column}/{row}.bin",
        "encoding": "FHT1",
        "contentEncoding": compression,
        "coarserLevels": "Every second sample of the level below is kept. Nothing is filtered.",
        "built": built,
        "minHeight": min_height,
        "maxHeight": max_height,
        "sources": sources,
        "license": "Public domain. Courtesy of the U.S. Geological Survey.",
        "tilesSha256": tiles_sha256,
        "levels": levels,
    }
    text = json.dumps(manifest, indent=2)
    # Keep each [column, row] pair on one line, so the tile lists stay readable.
    text = re.sub(r"\[\s+(\d+),\s+(\d+)\s+\]", r"[\1, \2]", text)
    (out / "manifest.json").write_text(text + "\n")
    return manifest


def build(
    area: dict,
    name: str,
    version: str,
    out_root: Path,
    compression: str = "br",
    title: str = "",
) -> dict:
    """Builds the pyramid for an area. Returns the manifest."""
    snapped = grid.snap_to_tiles(area["west"], area["south"], area["east"], area["north"])
    heights, report, _ = mosaic.build(snapped, name, HERE.parent / "mosaic" / "data")
    row0, column0 = grid.BOX_NORTH - snapped["north"], snapped["west"] - grid.BOX_WEST

    out = out_root / "terrain" / version
    if out.exists():
        shutil.rmtree(out)  # a rebuild leaves no tile behind from an earlier area
    digest = hashlib.sha256()
    levels = []
    for level in range(grid.TOP_LEVEL + 1):
        step = grid.step_for(level)
        tiles, total = [], 0
        for column, row, tile in grid.cut_level(heights, row0, column0, level):
            try:
                packed = compress(encode_tile(tile, step), compression)
            except ReliefTooLarge as error:
                # ADR 010: stop, never clip a height.
                raise SystemExit(f"Tile {level}/{column}/{row}: {error}") from error
            path = out / str(level) / str(column) / f"{row}.bin"
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(packed)
            digest.update(f"{level}/{column}/{row}\n".encode() + packed)
            tiles.append([column, row])
            total += len(packed)
        levels.append(
            {
                "level": level,
                "spacing": 1 << level,
                "step": step,
                "tileCount": len(tiles),
                "bytes": total,
                "tiles": tiles,
            }
        )
        print(f"  level {level}: {len(tiles):4d} tiles, {total / 1000:9,.0f} kB")

    manifest = write_manifest(
        out,
        version=version,
        compression=compression,
        built={"name": name, "title": title or name, **snapped},
        min_height=report["minHeight"],
        max_height=report["maxHeight"],
        sources=[
            {key: source[key] for key in ("project", "flown", "suppliesShare")}
            for source in report["sources"]
            if source["suppliesShare"] > 0
        ],
        tiles_sha256=digest.hexdigest(),
        levels=levels,
    )
    write_sample(out, manifest, heights, row0, column0)
    worst = verify(out, manifest, heights, row0, column0)
    print(f"  every tile read back and compared with the mosaic: worst error {worst * 100:.2f} cm")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    default = mosaic.DEFAULT_AREA
    for edge in ("west", "south", "east", "north"):
        parser.add_argument(f"--{edge}", type=int, default=default[edge], help="UTM meters")
    parser.add_argument("--name", default=default["name"], help="names the area in the manifest")
    parser.add_argument(
        "--title",
        default="Alta, upper Little Cottonwood Canyon, Utah",
        help="the place, in words a page can show",
    )
    parser.add_argument("--version", default="dev", help="the version folder to write")
    parser.add_argument("--out", type=Path, default=HERE / "data", help="where terrain/ goes")
    parser.add_argument(
        "--compression",
        choices=COMPRESSIONS,
        default="br",
        help="br for a host that sends Content-Encoding, gzip for one that cannot",
    )
    args = parser.parse_args()
    area = {edge: getattr(args, edge) for edge in ("west", "south", "east", "north")}

    manifest = build(area, args.name, args.version, args.out, args.compression, args.title)
    tiles = sum(level["tileCount"] for level in manifest["levels"])
    size = sum(level["bytes"] for level in manifest["levels"])
    print(f"Wrote {args.out / 'terrain' / args.version}")
    print(f"  {tiles} tiles, {size / 1e6:.1f} MB, tiles sha256 {manifest['tilesSha256'][:16]}")


if __name__ == "__main__":
    main()
