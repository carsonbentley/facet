#!/usr/bin/env python3
"""Measure how many bytes a terrain tile takes under each candidate format.

This feeds ADR 010 (tile addressing and encoding). It reads real 1 m lidar
around Alta from the same USGS file the M1 tile came from, cuts sample tiles
from four kinds of ground, and stores each one every way under test:

  - whole centimeters (or coarser steps) in 16-bit integers, with and without
    a predictor, in three byte layouts, under gzip, brotli and zstd
  - 32-bit floats, as the source has them
  - PNG, both 16-bit gray and the "Terrain-RGB" layout web maps use
  - LERC, the raster format Esri uses for elevation
  - a quantized mesh, the triangle format Cesium uses

It also cuts one 2 km square into tiles of 257, 513 and 1025 samples, and
thins it to 2, 4 and 8 m spacing, to see what tile size and pyramid level do.

Every integer format is decoded again here and must give back exactly the
stored values. Decode time in the browser is measured by a second script,
client/bench/decode.mjs, on the payload files this one writes.

Run from the repository root:

    python -m venv .venv && .venv/bin/pip install -r pipeline/bench/requirements.txt
    .venv/bin/python pipeline/bench/bench_encodings.py

It takes a few minutes, nearly all of it brotli at its highest setting. It
writes results/sizes.json and results/sizes.md next to this file, and the
payloads for the browser test under data/, which git ignores. Running it
again writes the same results.
"""

from __future__ import annotations

import argparse
import gzip
import io
import json
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import brotli
import lerc
import numpy as np
import rasterio
import zstandard
from PIL import Image
from pymartini import Martini, rescale_positions
from quantized_mesh_encoder import encode as encode_quantized_mesh
from rasterio.windows import Window

HERE = Path(__file__).resolve().parent

SOURCE_URL = (
    "https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1m/Projects/"
    "NV_USFSR4_D23/TIFF/USGS_1M_12_x44y450_NV_USFSR4_D23.tif"
)
EXPECTED_CRS_EPSG = 26912

# Sample tiles, 1025 samples a side at 1 m. `west` and `north` are the UTM
# coordinates of the north-west sample (a pixel center), as in the M1 tile.
# They were picked from a per-kilometer slope survey of the source file to
# cover the kinds of ground the Wasatch has. The source file covers only
# part of its 10 km cell, and all four sit inside the covered part.
SITES = {
    "baldy": {
        "west": 445462.5,
        "north": 4491784.5,
        "what": "The M1 tile: Mount Baldy's summit and north face, above Alta",
    },
    "gentle": {
        "west": 446994.5,
        "north": 4493005.5,
        "what": "The gentlest ground in the file: upper Little Cottonwood east of Alta",
    },
    "steep": {
        "west": 447984.5,
        "north": 4491025.5,
        "what": "The steepest ground in the file: the ridge south-east of Alta",
    },
    "canyon": {
        "west": 447994.5,
        "north": 4498005.5,
        "what": "Lower, forested ground on the Big Cottonwood side",
    },
}
SITE_SIZE = 1025

# One square of 2049 samples for the tile-size and pyramid-level tests. Its
# south-west tile of 1025 is the M1 tile.
REGION = {"west": 445462.5, "north": 4492808.5, "size": 2049}

STEPS = [0.01, 0.02, 0.05, 0.10]  # meters per stored unit
TILE_SIZES = [257, 513, 1025]
SPACINGS = [1, 2, 4, 8]  # meters, for the pyramid-level test
MESH_ERRORS = [0.25, 0.5, 1.0, 2.0]  # meters, for the quantized mesh
LERC_ERRORS = [0.005, 0.025, 0.05]  # meters, the same error as steps of 1, 5 and 10 cm

# The format the M1 tile uses, and the one this benchmark ends up pointing at.
M1_FORMAT = ("row", "u16", "gzip")
PICK_FORMAT = ("plane", "zigzag", "brotli")


# --- Reading the source -------------------------------------------------------


def read_square(dataset, west: float, north: float, size: int) -> np.ndarray:
    """Reads `size` by `size` samples whose north-west sample is at (west, north)."""
    transform = dataset.transform
    spacing = transform.a
    column = (west - spacing / 2 - transform.c) / spacing
    row = (transform.f - (north + spacing / 2)) / spacing
    if abs(column - round(column)) > 1e-3 or abs(row - round(row)) > 1e-3:
        raise SystemExit("A sample square does not sit on source pixel centers")
    heights = dataset.read(1, window=Window(round(column), round(row), size, size))
    if heights.shape != (size, size):
        raise SystemExit(f"A sample square runs off the source: got {heights.shape}")
    missing = int(np.count_nonzero(~np.isfinite(heights)))
    if dataset.nodata is not None:
        missing += int(np.count_nonzero(heights == dataset.nodata))
    if missing:
        raise SystemExit(f"{missing} samples in a sample square have no data")
    return heights


def read_samples(source: str) -> tuple[dict[str, np.ndarray], np.ndarray]:
    """Returns the four sample tiles and the 2049 region, as the source's float32."""
    # Without this GDAL lists the bucket folder first, which S3 refuses.
    with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"):
        with rasterio.open(source) as dataset:
            if dataset.crs.to_epsg() != EXPECTED_CRS_EPSG:
                raise SystemExit(f"Expected EPSG:{EXPECTED_CRS_EPSG}")
            if dataset.transform.a != 1.0 or dataset.transform.e != -1.0:
                raise SystemExit("Expected a north-up source at 1 m")
            sites = {
                name: read_square(dataset, site["west"], site["north"], SITE_SIZE)
                for name, site in SITES.items()
            }
            region = read_square(dataset, REGION["west"], REGION["north"], REGION["size"])
    return sites, region


def describe(heights: np.ndarray) -> dict:
    """Relief and steepness of a tile, so the table says what ground each one is."""
    slope = slope_degrees(heights)
    return {
        "minHeight": round(float(heights.min()), 2),
        "maxHeight": round(float(heights.max()), 2),
        "relief": round(float(heights.max() - heights.min()), 2),
        "meanSlopeDegrees": round(float(slope.mean()), 1),
        "shareSteeperThan35": round(float((slope > 35).mean()), 3),
    }


def slope_degrees(heights: np.ndarray) -> np.ndarray:
    """Slope at every sample, from the differences between its neighbors."""
    north, east = np.gradient(heights.astype(np.float64))
    return np.degrees(np.arctan(np.hypot(north, east)))


def step_error(heights: np.ndarray, step: float) -> dict:
    """What rounding to a step does to the heights and to the slope computed from them."""
    stored, base = quantize(heights, step)
    rounded = base + stored * step
    slope_change = np.abs(slope_degrees(rounded) - slope_degrees(heights))
    return {
        "largestHeightError": round(float(np.abs(rounded - heights).max()), 4),
        "rmsSlopeError": round(float(np.sqrt((slope_change**2).mean())), 3),
        "largestSlopeError": round(float(slope_change.max()), 2),
    }


# --- Integer formats ----------------------------------------------------------
#
# A tile is first turned into whole steps above a base height. Three choices
# follow, and the benchmark tries every combination:
#
#   predictor  what is stored in place of each value
#     none     the value
#     row      its difference from the sample to the west (what M1 does)
#     plane    its difference from west + north - north-west, which is what
#              the value would be if the ground were a flat tilted plane
#   layout     how the 16-bit numbers become bytes
#     u16      little-endian, low byte then high byte, sample by sample
#     split    all the low bytes, then all the high bytes
#     zigzag   as split, after folding negatives so small values of either
#              sign have a zero high byte (0, -1, 1, -2 become 0, 1, 2, 3)
#   codec      the general-purpose compressor on top


def quantize(heights: np.ndarray, step: float) -> tuple[np.ndarray, float]:
    """Heights as whole steps above a base. Returns them with the base."""
    base = float(np.floor(heights.min()))
    stored = np.rint((heights.astype(np.float64) - base) / step).astype(np.int64)
    return stored, base


def predict(stored: np.ndarray, predictor: str) -> np.ndarray:
    if predictor == "none":
        return stored
    west = np.diff(stored, axis=1, prepend=0)
    if predictor == "row":
        return west
    if predictor == "plane":
        # The difference of differences: value - west - north + north-west.
        return np.diff(west, axis=0, prepend=0)
    raise ValueError(predictor)


def unpredict(residual: np.ndarray, predictor: str) -> np.ndarray:
    """The reverse of predict(), in 16-bit wrapping arithmetic as the client does it."""
    values = residual.astype(np.uint16)
    if predictor in ("row", "plane"):
        values = np.cumsum(values, axis=1, dtype=np.uint16)
    if predictor == "plane":
        values = np.cumsum(values, axis=0, dtype=np.uint16)
    return values


def lay_out(residual: np.ndarray, layout: str) -> bytes:
    if layout == "zigzag":
        # Read each 16-bit pattern as a signed number first. Decoding wraps at
        # 65,536, so a residual and its wrapped twin decode to the same value.
        signed = (residual & 0xFFFF).astype(np.uint16).astype(np.int16).astype(np.int64)
        residual = (signed << 1) ^ (signed >> 63)
    words = (residual & 0xFFFF).astype("<u2")
    if layout == "u16":
        return words.tobytes()
    low = (words & 0xFF).astype(np.uint8)
    high = (words >> 8).astype(np.uint8)
    return low.tobytes() + high.tobytes()


def un_lay_out(data: bytes, layout: str, shape: tuple[int, int]) -> np.ndarray:
    if layout == "u16":
        return np.frombuffer(data, dtype="<u2").reshape(shape)
    count = shape[0] * shape[1]
    planes = np.frombuffer(data, dtype=np.uint8)
    words = planes[:count].astype(np.uint16) | (planes[count:].astype(np.uint16) << 8)
    if layout == "zigzag":
        words = (words >> 1) ^ (-(words & 1).astype(np.int16)).astype(np.uint16)
    return words.reshape(shape)


def integer_payload(stored: np.ndarray, predictor: str, layout: str) -> bytes:
    """The bytes before compression. Checks that they decode to `stored`."""
    if stored.max() > 0xFFFF:
        raise SystemExit("A tile's heights do not fit in 16 bits at this step")
    data = lay_out(predict(stored, predictor), layout)
    back = unpredict(un_lay_out(data, layout, stored.shape), predictor)
    if not np.array_equal(back, stored.astype(np.uint16)):
        raise SystemExit(f"{predictor}/{layout} does not decode to what was stored")
    return data


COMPRESSORS = {
    # mtime=0 keeps the gzip header the same on every run.
    "gzip": lambda data: gzip.compress(data, compresslevel=9, mtime=0),
    "brotli": lambda data: brotli.compress(data, quality=11, lgwin=24),
    "zstd": lambda data: zstandard.ZstdCompressor(level=19).compress(data),
}
PREDICTORS = ["none", "row", "plane"]
LAYOUTS = ["u16", "split", "zigzag"]


def integer_sizes(stored: np.ndarray, combos=None) -> dict[str, int]:
    """Compressed bytes for each "predictor/layout/codec" of one tile."""
    sizes = {}
    for predictor in PREDICTORS:
        for layout in LAYOUTS:
            if predictor == "none" and layout == "zigzag":
                continue  # nothing is negative, so there is nothing to fold
            wanted = [
                codec
                for codec in COMPRESSORS
                if combos is None or (predictor, layout, codec) in combos
            ]
            if not wanted:
                continue
            data = integer_payload(stored, predictor, layout)
            for codec in wanted:
                sizes[f"{predictor}/{layout}/{codec}"] = len(COMPRESSORS[codec](data))
    return sizes


# --- Other formats ------------------------------------------------------------


def float_sizes(heights: np.ndarray) -> dict[str, int]:
    """32-bit floats as the source has them: no height error at all."""
    plain = heights.astype("<f4").tobytes()
    # Byte shuffle: all the first bytes, then all the second bytes, and so on.
    shuffled = np.frombuffer(plain, dtype=np.uint8).reshape(-1, 4).T.tobytes()
    sizes = {}
    for codec, compress in COMPRESSORS.items():
        sizes[f"float32/{codec}"] = len(compress(plain))
        sizes[f"float32-shuffled/{codec}"] = len(compress(shuffled))
    return sizes


def png_bytes(array: np.ndarray) -> bytes:
    out = io.BytesIO()
    Image.fromarray(array).save(out, format="PNG", compress_level=9)
    return out.getvalue()


def terrain_rgb(stored: np.ndarray) -> np.ndarray:
    """Packs whole steps into the red, green and blue bytes, red highest."""
    return np.stack([(stored >> 16) & 0xFF, (stored >> 8) & 0xFF, stored & 0xFF], axis=-1).astype(
        np.uint8
    )


def png_sizes(heights: np.ndarray) -> dict[str, int]:
    stored_cm, _ = quantize(heights, 0.01)
    # Mapbox's published layout: tenths of a meter above -10,000 m.
    mapbox = np.rint((heights.astype(np.float64) + 10000.0) / 0.1).astype(np.int64)
    return {
        "png-gray16/1cm": len(png_bytes(stored_cm.astype(np.uint16))),
        "png-terrain-rgb/1cm": len(png_bytes(terrain_rgb(stored_cm))),
        "png-terrain-rgb/10cm-mapbox": len(png_bytes(terrain_rgb(mapbox))),
    }


def lerc_sizes(heights: np.ndarray) -> dict[str, int]:
    sizes = {}
    for error in LERC_ERRORS:
        result, _, blob = lerc.encode(heights, 1, False, None, error, 1)
        if result != 0:
            raise SystemExit(f"LERC failed with code {result}")
        _, decoded, _ = lerc.decode(blob)
        worst = float(np.abs(decoded.astype(np.float64) - heights).max())
        if worst > error + 1e-4:
            raise SystemExit(f"LERC is off by {worst} m, more than the {error} m asked for")
        sizes[f"lerc/{error * 100:g}cm"] = len(blob)
    return sizes


def mesh_sizes(heights: np.ndarray) -> dict[str, dict]:
    """A quantized mesh keeps only the triangles needed to stay within an error."""
    tile = Martini(heights.shape[0]).create_tile(heights.astype(np.float32))
    sizes = {}
    for error in MESH_ERRORS:
        vertices, triangles = tile.get_mesh(error)
        positions = rescale_positions(vertices, heights, bounds=(0, 0, 1, 1), flip_y=True)
        out = io.BytesIO()
        encode_quantized_mesh(out, positions, triangles)
        blob = out.getvalue()
        sizes[f"quantized-mesh/{error:g}m"] = {
            "bytes": len(blob),
            "gzipBytes": len(COMPRESSORS["gzip"](blob)),
            "vertices": int(len(vertices) // 2),
            "triangles": int(len(triangles) // 3),
        }
    return sizes


# --- Tile sizes and pyramid levels ---------------------------------------------


def cut_tiles(grid: np.ndarray, tile_size: int) -> list[np.ndarray]:
    """Cuts a square grid into tiles that share their edge samples with neighbors."""
    cells = tile_size - 1
    count = (grid.shape[0] - 1) // cells
    return [
        grid[r * cells : r * cells + tile_size, c * cells : c * cells + tile_size]
        for r in range(count)
        for c in range(count)
    ]


def tiling_row(tiles: list[np.ndarray], step: float, combos) -> dict:
    totals: dict[str, int] = {}
    for tile in tiles:
        stored, _ = quantize(tile, step)
        for name, size in integer_sizes(stored, combos).items():
            totals[name] = totals.get(name, 0) + size
    samples = sum(tile.size for tile in tiles)
    return {
        "tiles": len(tiles),
        "largestRelief": round(float(max(tile.max() - tile.min() for tile in tiles)), 1),
        "totalBytes": totals,
        "meanBytesPerTile": {name: round(total / len(tiles)) for name, total in totals.items()},
        "bitsPerSample": {name: round(total * 8 / samples, 2) for name, total in totals.items()},
    }


# --- Payloads for the browser test ----------------------------------------------


def write_payloads(heights: np.ndarray, folder: Path) -> None:
    """Writes the Mount Baldy tile, at three sizes, in the formats the browser test times."""
    folder.mkdir(parents=True, exist_ok=True)
    index = {"step": 0.01, "tiles": {}}
    for size in TILE_SIZES:
        tile = heights[-size:, :size]  # the south-west corner, so 1025 is the whole M1 tile
        stored, base = quantize(tile, 0.01)
        files = {}
        for predictor in ("row", "plane"):
            for layout in LAYOUTS:
                data = integer_payload(stored, predictor, layout)
                name = f"{size}-{predictor}-{layout}"
                (folder / f"{name}.bin").write_bytes(data)
                for codec, extension in (("gzip", "gz"), ("brotli", "br"), ("zstd", "zst")):
                    (folder / f"{name}.bin.{extension}").write_bytes(COMPRESSORS[codec](data))
                files[f"{predictor}-{layout}"] = f"{name}.bin"
        (folder / f"{size}-terrain-rgb.png").write_bytes(png_bytes(terrain_rgb(stored)))
        # What every decode must give back: the stored steps as plain uint16.
        (folder / f"{size}-expected.bin").write_bytes(stored.astype("<u2").tobytes())
        index["tiles"][str(size)] = {"size": size, "base": base, "files": files}
    (folder / "index.json").write_text(json.dumps(index, indent=2) + "\n")


# --- Report ---------------------------------------------------------------------


def kb(size: float) -> str:
    return f"{size / 1000:,.0f}"


def table(header: list[str], rows: list[list[str]]) -> str:
    lines = ["| " + " | ".join(header) + " |", "| " + " | ".join("---" for _ in header) + " |"]
    lines += ["| " + " | ".join(row) + " |" for row in rows]
    return "\n".join(lines)


def report(results: dict) -> str:
    names = list(SITES)
    parts = [
        "# Tile encoding sizes",
        "",
        "Written by `pipeline/bench/bench_encodings.py`. Do not edit by hand. What the numbers"
        " mean is in [the benchmark page](../../../docs/benchmarks/tile-encoding.md).",
        "",
        "Sizes are kB (1,000 bytes) for one tile of 1,025 by 1,025 samples at 1 m unless a table"
        " says otherwise.",
        "",
        "## The sample tiles",
        "",
        table(
            ["Tile", "Ground", "Lowest (m)", "Highest (m)", "Mean slope", "Steeper than 35°"],
            [
                [
                    name,
                    SITES[name]["what"],
                    f"{results['sites'][name]['minHeight']:,.0f}",
                    f"{results['sites'][name]['maxHeight']:,.0f}",
                    f"{results['sites'][name]['meanSlopeDegrees']:.0f}°",
                    f"{results['sites'][name]['shareSteeperThan35'] * 100:.0f}%",
                ]
                for name in names
            ],
        ),
        "",
        "## Integer formats at a 1 cm step",
        "",
        "Mean of the four tiles. Raw 16-bit data is 2,101 kB.",
        "",
    ]
    by_site = results["integerAt1cm"]
    rows = []
    for predictor in PREDICTORS:
        for layout in LAYOUTS:
            if f"{predictor}/{layout}/gzip" not in by_site[names[0]]:
                continue
            row = [predictor, layout]
            for codec in COMPRESSORS:
                key = f"{predictor}/{layout}/{codec}"
                row.append(kb(sum(by_site[name][key] for name in names) / len(names)))
            rows.append(row)
    parts += [table(["Predictor", "Layout", "gzip 9", "brotli 11", "zstd 19"], rows), ""]

    parts += ["## Each tile, for the M1 format and the best one", ""]
    m1 = "/".join(M1_FORMAT)
    pick = "/".join(PICK_FORMAT)
    parts += [
        table(
            ["Tile", f"{m1} (M1)", pick, "Saved"],
            [
                [
                    name,
                    kb(by_site[name][m1]),
                    kb(by_site[name][pick]),
                    f"{(1 - by_site[name][pick] / by_site[name][m1]) * 100:.0f}%",
                ]
                for name in names
            ],
        ),
        "",
        "## Height step",
        "",
        f"`{pick}`, mean of the four tiles. The largest height error is half the step. Slope"
        " error is the change in slope, computed from neighboring samples 1 m apart, against the"
        " slope of the unrounded source: the root mean square over the four tiles, and the worst"
        " single sample. The last column is the most relief one tile can hold in 16 bits.",
        "",
    ]
    rows = []
    for step in STEPS:
        sizes = results["bySteps"][f"{step:g}"]
        errors = results["stepErrors"][f"{step:g}"]
        mean = sum(sizes[name][pick] for name in names) / len(names)
        rms = (sum(errors[name]["rmsSlopeError"] ** 2 for name in names) / len(names)) ** 0.5
        rows.append(
            [
                f"{step * 100:g} cm",
                f"{step * 50:g} cm",
                kb(mean),
                f"{mean * 8 / SITE_SIZE**2:.2f}",
                f"{rms:.2f}°",
                f"{max(errors[name]['largestSlopeError'] for name in names):.1f}°",
                f"{0xFFFF * step:,.0f} m",
            ]
        )
    parts += [
        table(
            [
                "Step",
                "Largest height error",
                "kB",
                "Bits per sample",
                "Slope error (RMS)",
                "Slope error (worst)",
                "16-bit limit",
            ],
            rows,
        ),
        "",
        "## Other formats",
        "",
        "Mean of the four tiles.",
        "",
    ]
    others = results["otherFormats"]
    rows = []
    for key in others[names[0]]:
        values = [others[name][key] for name in names]
        if isinstance(values[0], dict):
            mean = sum(v["gzipBytes"] for v in values) / len(names)
            triangles = sum(v["triangles"] for v in values) / len(names)
            rows.append([key + " (gzip)", kb(mean), f"{triangles:,.0f} triangles"])
        else:
            rows.append([key, kb(sum(values) / len(names)), ""])
    parts += [table(["Format", "kB", "Note"], rows), ""]

    parts += [
        "## Tile size",
        "",
        "The 2,049 m square around Mount Baldy at 1 m, cut into tiles that share their edge"
        f" samples. 1 cm step, `{pick}` beside `{m1}`.",
        "",
    ]
    rows = []
    for size in TILE_SIZES:
        row = results["tileSizes"][str(size)]
        rows.append(
            [
                str(size),
                str(row["tiles"]),
                kb(row["meanBytesPerTile"][pick]),
                kb(row["totalBytes"][pick]),
                f"{row['bitsPerSample'][pick]:.2f}",
                kb(row["totalBytes"][m1]),
                f"{row['largestRelief']:,.0f} m",
            ]
        )
    parts += [
        table(
            [
                "Samples a side",
                "Tiles",
                "Mean kB per tile",
                "Total kB",
                "Bits per sample",
                "Total kB (M1 format)",
                "Most relief in one tile",
            ],
            rows,
        ),
        "",
        "## Pyramid level",
        "",
        "The same square thinned to coarser spacing by keeping every second, fourth and eighth"
        f" sample, cut into tiles of 257. `{pick}`.",
        "",
    ]
    rows = []
    for spacing in SPACINGS:
        for step in (0.01, 0.05):
            row = results["levels"][f"{spacing}"][f"{step:g}"]
            rows.append(
                [
                    f"{spacing} m",
                    f"{step * 100:g} cm",
                    str(row["tiles"]),
                    kb(row["meanBytesPerTile"][pick]),
                    f"{row['bitsPerSample'][pick]:.2f}",
                    f"{row['largestRelief']:,.0f} m",
                ]
            )
    parts += [
        table(
            [
                "Spacing",
                "Step",
                "Tiles",
                "Mean kB per tile",
                "Bits per sample",
                "Most relief in one tile",
            ],
            rows,
        ),
        "",
    ]
    return "\n".join(parts)


def all_formats(tile: np.ndarray) -> tuple[dict, dict]:
    """Every format for one sample tile. Runs in its own process, because brotli is slow."""
    integers = integer_sizes(quantize(tile, 0.01)[0])
    others = {**float_sizes(tile), **png_sizes(tile), **lerc_sizes(tile), **mesh_sizes(tile)}
    return integers, others


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument(
        "--source",
        default=SOURCE_URL,
        help="URL or local path of the source GeoTIFF (default: the USGS file over HTTP)",
    )
    args = parser.parse_args()

    sites, region = read_samples(args.source)
    if not np.array_equal(region[-SITE_SIZE:, :SITE_SIZE], sites["baldy"]):
        raise SystemExit("The region's south-west tile is not the M1 tile")

    results = {
        "source": SOURCE_URL,
        "sites": {name: {**SITES[name], **describe(tile)} for name, tile in sites.items()},
        "integerAt1cm": {},
        "bySteps": {},
        "stepErrors": {},
        "otherFormats": {},
        "tileSizes": {},
        "levels": {},
    }

    print("every format at 1 cm, one process per sample tile")
    with ProcessPoolExecutor() as pool:
        for name, (integers, others) in zip(sites, pool.map(all_formats, sites.values())):
            results["integerAt1cm"][name] = integers
            results["otherFormats"][name] = others

    shortlist = {M1_FORMAT, PICK_FORMAT, ("plane", "zigzag", "gzip"), ("plane", "zigzag", "zstd")}
    for step in STEPS:
        print(f"height step {step:g} m")
        results["bySteps"][f"{step:g}"] = {
            name: integer_sizes(quantize(tile, step)[0], shortlist) for name, tile in sites.items()
        }
        results["stepErrors"][f"{step:g}"] = {
            name: step_error(tile, step) for name, tile in sites.items()
        }

    for size in TILE_SIZES:
        print(f"tile size {size}")
        results["tileSizes"][str(size)] = tiling_row(cut_tiles(region, size), 0.01, shortlist)

    for spacing in SPACINGS:
        print(f"spacing {spacing} m")
        tiles = cut_tiles(region[::spacing, ::spacing], 257)
        results["levels"][f"{spacing}"] = {
            f"{step:g}": tiling_row(tiles, step, shortlist) for step in (0.01, 0.05)
        }

    out = HERE / "results"
    out.mkdir(exist_ok=True)
    (out / "sizes.json").write_text(json.dumps(results, indent=2) + "\n")
    (out / "sizes.md").write_text(report(results))
    write_payloads(sites["baldy"], HERE / "data" / "payloads")
    print(f"Wrote {out / 'sizes.json'}, {out / 'sizes.md'} and the browser payloads")


if __name__ == "__main__":
    main()
