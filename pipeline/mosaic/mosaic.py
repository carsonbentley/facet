#!/usr/bin/env python3
"""Mosaic stage: one elevation grid for an area, from the surveyed lidar sources.

This is the first stage of the terrain pipeline (ADR 005). Given a rectangle
on the project grid (NAD83 / UTM zone 12N, ADR 009) it

  1. looks up, in pipeline/sources/wasatch.json, which lidar files cover it,
  2. reads only the rectangle from each file, straight from the USGS bucket
     (the files are cloud-optimized, so a window read fetches a few blocks
     and not the whole 100 MB file),
  3. gives every 1 m sample to the first project in priority order that has
     data there, with no blending and no resampling,
  4. measures what it built: how much each project supplied, what is left
     uncovered, how big the step is at every join between two projects, and
     how the projects disagree where they overlap.

It writes three files to the output folder:

  heights.tif     the mosaic, 32-bit float meters, cloud-optimized layout
  provenance.tif  which project supplied each sample (0 = none; the numbers
                  are listed in report.json)
  report.json     the measurements above

Run from the repository root. The default area is a 4 km square at Alta
where two surveys meet:

    python -m venv .venv && .venv/bin/pip install -r pipeline/mosaic/requirements.txt
    .venv/bin/python pipeline/mosaic/mosaic.py

or name an area in UTM meters:

    .venv/bin/python pipeline/mosaic/mosaic.py --name baldy \\
        --west 445000 --south 4490000 --east 447000 --north 4492000
"""

from __future__ import annotations

import argparse
import json
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import rasterio
from rasterio.errors import RasterioIOError
from rasterio.transform import from_origin
from rasterio.windows import Window

from core import NO_SOURCE, fill_by_priority, overlap_report, seam_report

HERE = Path(__file__).resolve().parent
SOURCES = HERE.parent / "sources" / "wasatch.json"
NODATA = -999999.0  # what the USGS files use, kept for the mosaic

# NAD83 and NAD83(2011), both UTM zone 12N. Horizontally they differ by a few
# centimeters at most, far below one sample, so files in either are placed
# on the same grid (ADR 009). Which one each file uses is kept in the report.
ACCEPTED_EPSG = (26912, 6341)

# The area the stage is tested on: 4 km by 4 km at Alta, picked because the
# join between the 2023 Forest Service survey and the 2020 statewide survey
# runs through it, and a 2018 survey overlaps both.
DEFAULT_AREA = {
    "name": "alta-seam",
    "west": 443_000,
    "south": 4_493_000,
    "east": 447_000,
    "north": 4_497_000,
}


class OffGrid(Exception):
    """A source file whose samples are not on the project's 1 m grid."""


def files_for(area: dict, sources: dict) -> list[dict]:
    """The source files whose cell overlaps the area, in priority order."""
    priority = {project["project"]: project["priority"] for project in sources["projects"]}
    found = []
    for cell in sources["cells"]:
        overlaps = (
            cell["west"] < area["east"]
            and cell["east"] > area["west"]
            and cell["south"] < area["north"]
            and cell["north"] > area["south"]
        )
        if overlaps:
            for source in cell["sources"]:
                found.append(
                    {**source, "cell": cell["cell"], "priority": priority[source["project"]]}
                )
    return sorted(found, key=lambda file: (file["priority"], file["cell"]))


def read_area(file: dict, area: dict) -> tuple[np.ndarray, int]:
    """One file's heights over the area, NaN where it has none. Also returns its EPSG code.

    Sample (row 0, column 0) of the result is centered half a meter inside
    the area's north-west corner, which is a pixel center of the source.
    """
    width, height = area["east"] - area["west"], area["north"] - area["south"]
    heights = np.full((height, width), np.nan, dtype=np.float32)
    with (
        rasterio.Env(
            # Without this GDAL lists the bucket folder first, which S3 refuses.
            GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR",
            # The bucket drops a connection now and then when many are open.
            GDAL_HTTP_MAX_RETRY=5,
            GDAL_HTTP_RETRY_DELAY=2,
        ),
        rasterio.open(file["url"]) as source,
    ):
        epsg = source.crs.to_epsg()
        if epsg not in ACCEPTED_EPSG:
            raise SystemExit(f"{file['url']} is in EPSG:{epsg}, not UTM zone 12N")
        transform = source.transform
        if transform.b != 0 or transform.d != 0:
            raise SystemExit(f"{file['url']} is not north-up")
        # Where the area's corner falls in the file, in whole pixels. "On the
        # grid" allows a millimeter, because the files are not exact: origins
        # are off whole meters by hundredths of a millimeter, and the 2013
        # surveys give a pixel as 1.00000001 m, which adds up to a tenth of a
        # millimeter across a file. Anything more would need resampling,
        # which this stage refuses to do silently.
        drift = max(abs(transform.a - 1.0) * source.width, abs(transform.e + 1.0) * source.height)
        column, row = area["west"] - transform.c, transform.f - area["north"]
        if drift > 1e-3 or abs(column - round(column)) > 1e-3 or abs(row - round(row)) > 1e-3:
            raise OffGrid(file["url"])
        column, row = round(column), round(row)
        # The part of the area the file holds.
        left, top = max(column, 0), max(row, 0)
        right, bottom = min(column + width, source.width), min(row + height, source.height)
        if right <= left or bottom <= top:
            return heights, epsg
        block = source.read(1, window=Window(left, top, right - left, bottom - top), masked=True)
        block = np.ma.masked_invalid(block).astype(np.float32).filled(np.nan)
        heights[top - row : bottom - row, left - column : right - column] = block
    return heights, epsg


def merge_cells(files: list[dict], layers: list[np.ndarray]) -> tuple[list[str], list[np.ndarray]]:
    """Joins each project's files into one layer, since an area can span cells.

    Neighboring files of one project overlap by a few meters and agree
    there, so where two have data the first is kept.
    """
    projects: list[str] = []
    merged: list[np.ndarray] = []
    for file, layer in zip(files, layers):
        if file["project"] not in projects:
            projects.append(file["project"])
            merged.append(layer.copy())
        else:
            target = merged[projects.index(file["project"])]
            fill = np.isnan(target)
            target[fill] = layer[fill]
    return projects, merged


def write_raster(path: Path, data: np.ndarray, area: dict, nodata: float) -> None:
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        height=data.shape[0],
        width=data.shape[1],
        count=1,
        dtype=data.dtype,
        crs="EPSG:26912",
        transform=from_origin(area["west"], area["north"], 1.0, 1.0),
        nodata=nodata,
        tiled=True,
        blockxsize=512,
        blockysize=512,
        compress="deflate",
        predictor=3 if data.dtype == np.float32 else 2,
    ) as out:
        out.write(data, 1)


def read_with_retries(file: dict, area: dict, tries: int = 5) -> tuple[np.ndarray, int] | None:
    """read_area, tried again when the connection fails. A whole-box build makes
    tens of thousands of requests, and a few of them are dropped.

    Returns None for a file that is not on the grid. It is left out, and the
    caller says so in its report.
    """
    for attempt in range(tries):
        try:
            return read_area(file, area)
        except OffGrid:
            return None
        except RasterioIOError:
            if attempt == tries - 1:
                raise
            time.sleep(5 * 2**attempt)
    raise AssertionError("unreachable")


def read_layers(
    area: dict, sources: dict, threads: int = 8
) -> tuple[list[str], list[np.ndarray], dict[str, list[int]], list[str]]:
    """Reads an area from every file that covers it.

    Returns the projects that have data there in priority order, one layer of
    heights for each (NaN where it has none), the EPSG codes each project's
    files carry, and the addresses of files left out for being off the grid.
    The first two are empty where nothing covers the area.
    """
    box = sources["box"]
    inside = (
        area["west"] >= box["west"]
        and area["east"] <= box["east"]
        and area["south"] >= box["south"]
        and area["north"] <= box["north"]
    )
    if not inside:
        raise SystemExit("The area reaches outside the surveyed Wasatch box")

    files = files_for(area, sources)
    with ThreadPoolExecutor(threads) as pool:
        read = list(pool.map(lambda file: read_with_retries(file, area), files))
    off_grid = [file["url"] for file, result in zip(files, read) if result is None]
    files = [file for file, result in zip(files, read) if result is not None]
    read = [result for result in read if result is not None]
    projects, layers = merge_cells(files, [heights for heights, _ in read])
    # A project listed for the cell may have nothing in this part of it.
    kept = [i for i, layer in enumerate(layers) if np.isfinite(layer).any()]
    epsg: dict[str, set[int]] = {}
    for file, (_, code) in zip(files, read):
        epsg.setdefault(file["project"], set()).add(code)
    projects = [projects[i] for i in kept]
    return projects, [layers[i] for i in kept], {p: sorted(epsg[p]) for p in projects}, off_grid


def build(area: dict, name: str, out_root: Path) -> tuple[np.ndarray, dict, Path]:
    """Builds the mosaic for an area and writes it. Returns the heights (NaN where
    nothing covers), the report and the output folder."""
    sources = json.loads(SOURCES.read_text())
    print(f"Reading {len(files_for(area, sources))} files")
    projects, layers, epsg, off_grid = read_layers(area, sources)
    for url in off_grid:
        print(f"  left out, not on the 1 m grid: {url}")
    if not layers:
        raise SystemExit("No source has data in the area")

    heights, provenance = fill_by_priority(layers)
    samples = heights.size
    flown = {project["project"]: project["flown"] for project in sources["projects"]}

    covered = provenance != NO_SOURCE
    report = {
        "description": "Written by pipeline/mosaic/mosaic.py. Heights are meters, NAVD88.",
        "area": {"name": name, **area},
        "crs": "EPSG:26912",
        "samples": samples,
        "minHeight": round(float(np.nanmin(heights)), 2),
        "maxHeight": round(float(np.nanmax(heights)), 2),
        "uncoveredSamples": int((~covered).sum()),
        "leftOutOffGrid": off_grid,
        "sources": [
            {
                "number": number,
                "project": project,
                "flown": flown[project],
                "epsg": epsg[project],
                "hasDataShare": round(float(np.isfinite(layer).mean()), 4),
                "suppliesShare": round(float((provenance == number).mean()), 4),
            }
            for number, (project, layer) in enumerate(zip(projects, layers), start=1)
        ],
        "seams": [
            {**seam, "projects": [projects[n - 1] for n in seam["between"]]}
            for seam in seam_report(provenance, layers)
        ],
        "overlaps": [
            {
                "first": projects[i],
                "second": projects[j],
                "secondMinusFirst": overlap,
            }
            for i in range(len(layers))
            for j in range(i + 1, len(layers))
            if (overlap := overlap_report(layers[i], layers[j])) is not None
        ],
    }

    out = out_root / name
    out.mkdir(parents=True, exist_ok=True)
    write_raster(
        out / "heights.tif", np.where(covered, heights, NODATA).astype(np.float32), area, NODATA
    )
    write_raster(out / "provenance.tif", provenance, area, NO_SOURCE)
    (out / "report.json").write_text(json.dumps(report, indent=2) + "\n")

    return heights, report, out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    for edge in ("west", "south", "east", "north"):
        parser.add_argument(f"--{edge}", type=int, default=DEFAULT_AREA[edge], help="UTM meters")
    parser.add_argument("--name", default=DEFAULT_AREA["name"], help="names the output folder")
    parser.add_argument("--out", type=Path, default=HERE / "data", help="where output folders go")
    args = parser.parse_args()
    area = {edge: getattr(args, edge) for edge in ("west", "south", "east", "north")}
    if area["east"] <= area["west"] or area["north"] <= area["south"]:
        raise SystemExit("The area is empty")

    heights, report, out = build(area, args.name, args.out)

    print(f"Wrote {out}")
    print(
        f"  {heights.shape[1]:,} by {heights.shape[0]:,} samples, {report['minHeight']} to"
        f" {report['maxHeight']} m, {report['uncoveredSamples']:,} uncovered"
    )
    for source in report["sources"]:
        print(
            f"  {source['number']} {source['project']:32s} has {source['hasDataShare']:6.1%}"
            f" supplies {source['suppliesShare']:6.1%}"
        )
    for seam in report["seams"]:
        step = seam["step"]
        measured = (
            f"median {step['median']:+.3f} m, 95% within {step['p95Abs']:.3f} m"
            if step
            else "no overlap"
        )
        print(
            f"  seam {seam['projects'][0]} / {seam['projects'][1]}: {seam['seamSamples']:,} samples, {measured}"
        )
    for overlap in report["overlaps"]:
        stats = overlap["secondMinusFirst"]
        print(
            f"  overlap {overlap['second']} minus {overlap['first']}: {stats['samples']:,} samples,"
            f" median {stats['median']:+.3f} m, rms {stats['rms']:.3f} m"
        )


if __name__ == "__main__":
    main()
