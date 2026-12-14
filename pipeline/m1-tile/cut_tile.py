#!/usr/bin/env python3
"""Cut one heightmap tile for milestone M1 from USGS 3DEP 1 m lidar.

This is a one-off, not the terrain pipeline (that is M2). It reads a square
window around Mount Baldy, above Alta in upper Little Cottonwood Canyon,
straight from the USGS file over HTTP, and writes two files the client can
load:

  heights.bin    the heights, packed (see "Encoding" below)
  manifest.json  where the tile is, how to decode it, and where it came from

The source is a cloud-optimized GeoTIFF, so only the blocks that cover the
window are downloaded (a few megabytes of a 110 MB file).

Encoding. Heights are stored as whole numbers of centimeters above a base
height, as unsigned 16-bit integers, row by row from the north-west corner.
Each value is then replaced by its difference from the value to its west
(the first value of a row is kept as it is), and the result is gzipped.
Neighboring heights are close, so the differences are small numbers that
compress about three times better than the heights themselves. To decode:
gunzip, read little-endian uint16, take a running sum along each row
(wrapping at 65536), then height = base + value * step.

Run from the repository root:

    python -m venv .venv && .venv/bin/pip install -r pipeline/m1-tile/requirements.txt
    .venv/bin/python pipeline/m1-tile/cut_tile.py

Running it again writes byte-identical files.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
from pathlib import Path

import numpy as np
import rasterio
from rasterio.windows import Window

# --- Source -----------------------------------------------------------------
# Found with the USGS National Map products API on 2026-12-14:
#   https://tnmaccess.nationalmap.gov/api/v1/products
#     ?datasets=Digital Elevation Model (DEM) 1 meter
#     &bbox=-111.66,40.57,-111.62,40.60&prodFormats=GeoTIFF
# Three projects cover this 10 km cell. This one is the newest, was flown in
# summer (no snow on the ground), and has no gaps in the window below.
SOURCE_TITLE = "USGS 1 Meter 12 x44y450 NV_USFSR4_D23"
SOURCE_URL = (
    "https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1m/Projects/"
    "NV_USFSR4_D23/TIFF/USGS_1M_12_x44y450_NV_USFSR4_D23.tif"
)
SOURCE_METADATA_URL = (
    "https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1m/Projects/"
    "NV_USFSR4_D23/metadata/USGS_1M_12_x44y450_NV_USFSR4_D23.xml"
)
# From the metadata file above.
SOURCE_COLLECTED = ["2023-07-26", "2023-09-13"]
SOURCE_PUBLISHED = "2026-06-24"
EXPECTED_CRS_EPSG = 26912  # NAD83 / UTM zone 12N, meters
VERTICAL_DATUM = "NAVD88"

# --- Tile -------------------------------------------------------------------
TILE_NAME = "m1-baldy"
# Samples per side. 1025 samples make 1024 cells, a power of two, which is
# what the level-of-detail scheme will want later.
TILE_SIZE = 1025
# The window is placed in whole source pixels, so nothing is resampled.
# These are the UTM coordinates of the north-west sample (a pixel center).
# The box holds the summit of Mount Baldy (about 200 m in from the south
# edge) and its north face down toward Collins Gulch.
TILE_WEST = 445462.5
TILE_NORTH = 4491784.5

# --- Encoding ---------------------------------------------------------------
HEIGHT_STEP = 0.01  # meters per stored unit
MAX_STORED = 65535

DEFAULT_OUT = Path(__file__).resolve().parents[2] / "client" / "public" / "tiles" / TILE_NAME


def read_window(source: str) -> tuple[np.ndarray, float]:
    """Reads the tile's heights from the source. Returns them with the sample spacing."""
    # Without this GDAL lists the bucket folder first, which S3 refuses.
    with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"):
        with rasterio.open(source) as dataset:
            epsg = dataset.crs.to_epsg()
            if epsg != EXPECTED_CRS_EPSG:
                raise SystemExit(f"Expected EPSG:{EXPECTED_CRS_EPSG}, the source is EPSG:{epsg}")

            transform = dataset.transform
            spacing = transform.a
            if transform.e != -spacing or transform.b != 0 or transform.d != 0:
                raise SystemExit("Expected a north-up source with square pixels")

            # Sample (0, 0) is a pixel center, half a pixel in from the pixel's corner.
            # The file's origin is off whole meters by a few hundredths of a
            # millimeter, so "on a pixel center" allows for a millimeter.
            column = (TILE_WEST - spacing / 2 - transform.c) / spacing
            row = (transform.f - (TILE_NORTH + spacing / 2)) / spacing
            if abs(column - round(column)) > 1e-3 or abs(row - round(row)) > 1e-3:
                raise SystemExit("The tile corner does not sit on a source pixel center")

            window = Window(round(column), round(row), TILE_SIZE, TILE_SIZE)
            heights = dataset.read(1, window=window, boundless=False)
            if heights.shape != (TILE_SIZE, TILE_SIZE):
                raise SystemExit(f"The window runs off the source: got {heights.shape}")

            nodata = dataset.nodata
            missing = int(np.count_nonzero(heights == nodata)) if nodata is not None else 0
            missing += int(np.count_nonzero(~np.isfinite(heights)))
            if missing:
                raise SystemExit(f"{missing} samples in the window have no data")

            return heights.astype(np.float64), float(spacing)


def encode(heights: np.ndarray) -> tuple[bytes, float]:
    """Packs heights as described in the module docstring. Returns the bytes and the base height."""
    base = float(np.floor(heights.min()))
    stored = np.rint((heights - base) / HEIGHT_STEP).astype(np.int64)
    if stored.max() > MAX_STORED:
        raise SystemExit(
            f"The tile spans {heights.max() - base:.1f} m, more than "
            f"{MAX_STORED * HEIGHT_STEP:.0f} m fits at a {HEIGHT_STEP} m step"
        )
    # Difference from the sample to the west. The first column is kept as it is.
    deltas = np.diff(stored, axis=1, prepend=0)
    packed = (deltas & 0xFFFF).astype("<u2").tobytes()
    # mtime=0 keeps the gzip header, and so the whole file, the same on every run.
    return gzip.compress(packed, compresslevel=9, mtime=0), base


def decode(data: bytes, base: float) -> np.ndarray:
    """The reverse of encode(), written the way the client will do it."""
    deltas = np.frombuffer(gzip.decompress(data), dtype="<u2").reshape(TILE_SIZE, TILE_SIZE)
    stored = np.cumsum(deltas.astype(np.uint64), axis=1) & 0xFFFF
    return base + stored.astype(np.float64) * HEIGHT_STEP


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument(
        "--source",
        default=SOURCE_URL,
        help="URL or local path of the source GeoTIFF (default: the USGS file over HTTP)",
    )
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT, help="output folder")
    args = parser.parse_args()

    heights, spacing = read_window(args.source)
    data, base = encode(heights)

    # Check the packed file against the source before anything is written.
    worst = float(np.abs(decode(data, base) - heights).max())
    if worst > HEIGHT_STEP / 2 + 1e-9:
        raise SystemExit(f"Round trip is off by {worst} m, more than half a step")

    summit_row, summit_column = np.unravel_index(int(heights.argmax()), heights.shape)
    manifest = {
        "name": TILE_NAME,
        "description": (
            "Mount Baldy and its north face, above Alta in upper Little Cottonwood Canyon, "
            "Utah. Bare-earth lidar at 1 m."
        ),
        "size": TILE_SIZE,
        "spacing": spacing,
        "crs": f"EPSG:{EXPECTED_CRS_EPSG}",
        "west": TILE_WEST,
        "north": TILE_NORTH,
        "layout": "Row 0 is the north edge, column 0 is the west edge. Samples are pixel centers.",
        "units": "m",
        "verticalDatum": VERTICAL_DATUM,
        "minHeight": round(float(heights.min()), 3),
        "maxHeight": round(float(heights.max()), 3),
        "highestSample": {
            "column": int(summit_column),
            "row": int(summit_row),
            "easting": TILE_WEST + int(summit_column) * spacing,
            "northing": TILE_NORTH - int(summit_row) * spacing,
        },
        "heights": {
            "file": "heights.bin",
            "compression": "gzip",
            "encoding": "uint16-row-delta",
            "byteOrder": "little",
            "base": base,
            "step": HEIGHT_STEP,
            "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
        },
        "source": {
            "product": "USGS 3D Elevation Program (3DEP) 1 meter DEM",
            "title": SOURCE_TITLE,
            "url": SOURCE_URL,
            "metadata": SOURCE_METADATA_URL,
            "collected": SOURCE_COLLECTED,
            "published": SOURCE_PUBLISHED,
            "license": "Public domain. Courtesy of the U.S. Geological Survey.",
        },
        "generatedBy": "pipeline/m1-tile/cut_tile.py",
    }

    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "heights.bin").write_bytes(data)
    (args.out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")

    print(f"Wrote {args.out}")
    print(f"  {TILE_SIZE} x {TILE_SIZE} samples at {spacing:g} m, EPSG:{EXPECTED_CRS_EPSG}")
    print(f"  heights {heights.min():.2f} to {heights.max():.2f} m ({VERTICAL_DATUM})")
    print(f"  heights.bin {len(data):,} bytes, round trip within {worst * 100:.2f} cm")


if __name__ == "__main__":
    main()
