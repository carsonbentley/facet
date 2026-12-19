"""Measures how a conditions snapshot should be stored (ADR 028).

Reads real SNODAS days, cuts out the Wasatch box, puts depth, water and the
day's snowfall on the terrain's UTM grid at several spacings, and measures
how big each candidate encoding is and how much of the source survives.

    python pipeline/bench/bench_snapshot.py SNODAS_20261219.tar SNODAS_20230401.tar

The files are the daily tars of NSIDC data set G02158 (masked). Results go
to pipeline/bench/results/snapshot.json and snapshot.md.
"""

from __future__ import annotations

import argparse
import gzip
import io
import json
import re
import sys
import tarfile
import zlib
from pathlib import Path

import brotli
import numpy as np
import zstandard
from PIL import Image
from pyproj import Transformer

# The Wasatch box in UTM 12N (pipeline/sources/wasatch.json, ADR 009).
BOX_WEST, BOX_EAST = 418_000, 466_000
BOX_SOUTH, BOX_NORTH = 4_465_000, 4_588_000

# The SNODAS products a snapshot is made from: file code, what a stored
# unit is worth, and the name of the layer it becomes.
PRODUCTS = {
    "snow-depth": ("1036tS__", "1 mm of snow"),
    "snow-water": ("1034tS__", "1 mm of water"),
    "new-snow": ("1025SlL01", "0.1 mm of water in 24 h"),
}
SOURCE_NO_DATA = -9999
NO_DATA = 65535  # in a snapshot, which holds unsigned 16-bit numbers

SPACINGS = (250, 500, 1000)
CHOSEN_SPACING = 500

RESULTS = Path(__file__).parent / "results"


def read_product(tar_path: Path, code: str):
    """One product of a SNODAS day as (grid, header). The grid is rows from the north."""
    with tarfile.open(tar_path) as tar:
        names = [n for n in tar.getnames() if code in n]
        text = gzip.decompress(tar.extractfile(next(n for n in names if n.endswith(".txt.gz"))).read())
        data = gzip.decompress(tar.extractfile(next(n for n in names if n.endswith(".dat.gz"))).read())
    header = dict(re.findall(r"^(.+?):\s*(.*?)\s*$", text.decode("ascii", "replace"), re.M))
    rows, columns = int(header["Number of rows"]), int(header["Number of columns"])
    grid = np.frombuffer(data, dtype=">i2").reshape(rows, columns)
    return grid, header


def source_position(header: dict, lon: np.ndarray, lat: np.ndarray):
    """Where a place is in the source grid, as fractional (row, column) of cell centres."""
    west = float(header["Minimum x-axis coordinate"])
    north = float(header["Maximum y-axis coordinate"])
    dx, dy = float(header["X-axis resolution"]), float(header["Y-axis resolution"])
    return (north - lat) / dy - 0.5, (lon - west) / dx - 0.5


def blend(grid: np.ndarray, row: np.ndarray, column: np.ndarray) -> np.ndarray:
    """Values blended between the four cell centres around each place.

    A cell with no value takes no part, and the others share its weight.
    A place with no valued cell around it has no value (NaN).
    """
    r0, c0 = np.floor(row).astype(int), np.floor(column).astype(int)
    fr, fc = row - r0, column - c0
    total = np.zeros(row.shape)
    weight = np.zeros(row.shape)
    for dr, dc, w in ((0, 0, (1 - fr) * (1 - fc)), (0, 1, (1 - fr) * fc), (1, 0, fr * (1 - fc)), (1, 1, fr * fc)):
        value = grid[r0 + dr, c0 + dc].astype(float)
        valid = value != SOURCE_NO_DATA
        total += np.where(valid, value * w, 0)
        weight += np.where(valid, w, 0)
    return np.where(weight > 1e-9, total / np.maximum(weight, 1e-9), np.nan)


def snapshot_grid(spacing: int):
    """Eastings and northings of a snapshot's samples: on the box's edges and every `spacing` m between."""
    east = np.arange(BOX_WEST, BOX_EAST + 1, spacing)
    north = np.arange(BOX_NORTH, BOX_SOUTH - 1, -spacing)
    return np.meshgrid(east, north)


def to_snapshot(grid: np.ndarray, header: dict, spacing: int, to_lonlat: Transformer) -> np.ndarray:
    east, north = snapshot_grid(spacing)
    lon, lat = to_lonlat.transform(east, north)
    values = blend(grid, *source_position(header, lon, lat))
    return np.where(np.isnan(values), NO_DATA, np.rint(values)).astype("<u2")


def source_cells_in_box(grid: np.ndarray, header: dict, to_utm: Transformer):
    """The source cells whose centres are in the box: (values, easting, northing)."""
    west = float(header["Minimum x-axis coordinate"])
    north = float(header["Maximum y-axis coordinate"])
    dx, dy = float(header["X-axis resolution"]), float(header["Y-axis resolution"])
    # A window of the country that surely holds the box.
    rows = slice(int((north - 41.6) / dy), int((north - 40.2) / dy))
    columns = slice(int((-112.1 - west) / dx), int((-111.3 - west) / dx))
    lat = north - (np.arange(rows.start, rows.stop) + 0.5) * dy
    lon = west + (np.arange(columns.start, columns.stop) + 0.5) * dx
    lon, lat = np.meshgrid(lon, lat)
    easting, northing = to_utm.transform(lon, lat)
    inside = (easting >= BOX_WEST) & (easting <= BOX_EAST) & (northing >= BOX_SOUTH) & (northing <= BOX_NORTH)
    # The source's own rows and columns that hold every one of those cells.
    held = grid[rows, columns][np.ix_(inside.any(axis=1), inside.any(axis=0))]
    return grid[rows, columns][inside], easting[inside], northing[inside], held


def read_back(snapshot: np.ndarray, spacing: int, easting: np.ndarray, northing: np.ndarray) -> np.ndarray:
    """What the page would draw at a place: the snapshot blended between its four samples."""
    column = (easting - BOX_WEST) / spacing
    row = (BOX_NORTH - northing) / spacing
    c0 = np.clip(np.floor(column).astype(int), 0, snapshot.shape[1] - 2)
    r0 = np.clip(np.floor(row).astype(int), 0, snapshot.shape[0] - 2)
    fc, fr = column - c0, row - r0
    total = np.zeros(column.shape)
    weight = np.zeros(column.shape)
    for dr, dc, w in ((0, 0, (1 - fr) * (1 - fc)), (0, 1, (1 - fr) * fc), (1, 0, fr * (1 - fc)), (1, 1, fr * fc)):
        value = snapshot[r0 + dr, c0 + dc].astype(float)
        valid = value != NO_DATA
        total += np.where(valid, value * w, 0)
        weight += np.where(valid, w, 0)
    return np.where(weight > 1e-9, total / np.maximum(weight, 1e-9), np.nan)


def left_differences(snapshot: np.ndarray) -> bytes:
    """Each sample less the one to its west, wrapping at 16 bits, low bytes then high bytes."""
    difference = snapshot.copy()
    difference[:, 1:] = snapshot[:, 1:] - snapshot[:, :-1]
    raw = difference.astype("<u2").tobytes()
    return raw[0::2] + raw[1::2]


def tile_packing(snapshot: np.ndarray) -> bytes:
    """The packing of a terrain tile (ADR 010): predict from west, north and north-west, fold the sign, split the bytes."""
    stored = snapshot.astype(np.int64)
    residual = np.diff(np.diff(stored, axis=1, prepend=0), axis=0, prepend=0)
    signed = (residual & 0xFFFF).astype(np.uint16).astype(np.int16).astype(np.int64)
    folded = ((signed << 1) ^ (signed >> 15)) & 0xFFFF
    return (folded & 0xFF).astype(np.uint8).tobytes() + (folded >> 8).astype(np.uint8).tobytes()


def png16(snapshot: np.ndarray) -> bytes:
    out = io.BytesIO()
    Image.fromarray(snapshot.astype(np.uint16)).save(out, format="PNG", compress_level=9)
    return out.getvalue()


def as_json(snapshot: np.ndarray) -> bytes:
    rows = [[None if v == NO_DATA else int(v) for v in row] for row in snapshot]
    return json.dumps(rows, separators=(",", ":")).encode()


def encodings(snapshot: np.ndarray) -> dict[str, int]:
    raw = snapshot.astype("<u2").tobytes()
    return {
        "raw": len(raw),
        "gzip": len(zlib.compress(raw, 9)),
        "zstd": len(zstandard.ZstdCompressor(level=19).compress(raw)),
        "brotli": len(brotli.compress(raw, quality=11)),
        "differences, brotli": len(brotli.compress(left_differences(snapshot), quality=11)),
        "tile packing, brotli": len(brotli.compress(tile_packing(snapshot), quality=11)),
        "png": len(png16(snapshot)),
        "json, brotli": len(brotli.compress(as_json(snapshot), quality=11)),
    }


def measure_day(tar_path: Path) -> dict:
    to_lonlat = Transformer.from_crs("EPSG:26912", "EPSG:4326", always_xy=True)
    to_utm = Transformer.from_crs("EPSG:4326", "EPSG:26912", always_xy=True)
    day = re.search(r"(\d{8})", tar_path.name).group(1)
    result = {"day": f"{day[:4]}-{day[4:6]}-{day[6:]}", "sourceBytes": tar_path.stat().st_size, "layers": {}}
    for layer, (code, unit) in PRODUCTS.items():
        grid, header = read_product(tar_path, code)
        cells, easting, northing, held = source_cells_in_box(grid, header, to_utm)
        valued = cells != SOURCE_NO_DATA
        entry = {
            "unit": unit,
            "sourceCells": int(cells.size),
            "sourceCellsWithoutValue": int((~valued).sum()),
            "sourceMax": int(cells[valued].max()),
            "sourceMean": round(float(cells[valued].mean()), 1),
            # The source's own cells, not put on the terrain's grid, packed the same way.
            "sourceWindow": f"{held.shape[1]} x {held.shape[0]}",
            "sourceWindowBytes": len(
                brotli.compress(tile_packing(np.where(held == SOURCE_NO_DATA, NO_DATA, held.astype(np.int64))), quality=11)
            ),
            "spacings": {},
        }
        for spacing in SPACINGS:
            snapshot = to_snapshot(grid, header, spacing, to_lonlat)
            back = read_back(snapshot, spacing, easting[valued], northing[valued])
            error = np.abs(back - cells[valued])
            seen = ~np.isnan(error)
            entry["spacings"][str(spacing)] = {
                "columns": int(snapshot.shape[1]),
                "rows": int(snapshot.shape[0]),
                "samplesWithoutValue": int((snapshot == NO_DATA).sum()),
                "bytes": encodings(snapshot),
                # How far the snapshot, read at a source cell's centre, is from that cell.
                "meanError": round(float(error[seen].mean()), 2),
                "p99Error": round(float(np.percentile(error[seen], 99)), 1),
                "maxError": round(float(error[seen].max()), 1),
            }
        result["layers"][layer] = entry
    return result


def write_markdown(days: list[dict]) -> str:
    lines = [
        "# Conditions snapshot sizes",
        "",
        "Written by `pipeline/bench/bench_snapshot.py`. Do not edit by hand. What the numbers mean is in"
        " [the benchmark page](../../../docs/benchmarks/snapshot-format.md).",
        "",
        "Sizes are bytes for one layer of one day over the whole box.",
        "",
    ]
    for day in days:
        lines += [f"## {day['day']}", "", f"The day's SNODAS file is {day['sourceBytes']:,} bytes.", ""]
        names = list(next(iter(day["layers"].values()))["spacings"][str(CHOSEN_SPACING)]["bytes"])
        lines += [
            f"### Encodings at {CHOSEN_SPACING} m",
            "",
            "| Layer | " + " | ".join(names) + " |",
            "| --- |" + " ---: |" * len(names),
        ]
        for layer, entry in day["layers"].items():
            sizes = entry["spacings"][str(CHOSEN_SPACING)]["bytes"]
            lines.append(f"| {layer} | " + " | ".join(f"{sizes[n]:,}" for n in names) + " |")
        lines += [
            "",
            "### Spacings",
            "",
            "Error is the snapshot read back at each source cell's centre, less that cell, in the layer's stored unit.",
            "",
            "| Layer | Unit | Largest in source | Spacing, m | Samples | Tile packing, brotli | Mean error | 99th percentile | Largest error |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
        for layer, entry in day["layers"].items():
            for spacing, s in entry["spacings"].items():
                lines.append(
                    f"| {layer} | {entry['unit']} | {entry['sourceMax']:,} | {spacing} | "
                    f"{s['columns']} x {s['rows']} | {s['bytes']['tile packing, brotli']:,} | "
                    f"{s['meanError']} | {s['p99Error']} | {s['maxError']} |"
                )
            lines.append(
                f"| {layer} | {entry['unit']} | {entry['sourceMax']:,} | the source's own cells | "
                f"{entry['sourceWindow']} | {entry['sourceWindowBytes']:,} | 0 | 0 | 0 |"
            )
        lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("tars", nargs="+", type=Path, help="SNODAS_YYYYMMDD.tar files")
    args = parser.parse_args()
    days = [measure_day(path) for path in args.tars]
    RESULTS.mkdir(exist_ok=True)
    (RESULTS / "snapshot.json").write_text(json.dumps(days, indent=2) + "\n")
    (RESULTS / "snapshot.md").write_text(write_markdown(days))
    print(write_markdown(days))
    return 0


if __name__ == "__main__":
    sys.exit(main())
