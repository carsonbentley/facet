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
  4. takes the ground the 2020 statewide survey flew over snow from an older
     survey, where pipeline/sources/snow-2020.png marks one,
  5. measures what it built: how much each project supplied, what is left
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
import functools
import json
import os
import time
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import rasterio
from rasterio.errors import RasterioIOError
from rasterio.transform import from_origin
from rasterio.windows import Window

from core import NO_SOURCE, fill_by_priority, finer, in_place_of, overlap_report, seam_report

HERE = Path(__file__).resolve().parent
SOURCES = HERE.parent / "sources" / "wasatch.json"
# Ground the 2020 statewide survey flew over late snow, and the older surveys
# that stand in for it there. Written by pipeline/sources/snow_sources.py.
SNOW = HERE.parent / "sources" / "snow-sources-2020.json"
SNOW_MARKS = HERE.parent / "sources" / "snow-2020.png"
SNOW_SURVEY = "UT_StatewideNCentral_2020_A20"
STAND_IN = ", in place of snow"  # ends the name a replacement goes by in reports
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


def load_sources() -> dict:
    """The source list, with each replacement for snow added as a project of its own.

    A replacement is named after its survey with STAND_IN on the end, so that
    reports count the ground it supplies apart from the ground the same
    survey supplies in the ordinary way. Its priority is above every real
    one and is only a number to tell it by: where it applies is decided by
    the snow marks, not by rank.
    """
    sources = json.loads(SOURCES.read_text())
    last = max(project["priority"] for project in sources["projects"])
    for replacement in json.loads(SNOW.read_text())["replacements"]:
        sources["projects"].append(
            {
                "project": replacement["survey"] + STAND_IN,
                "priority": last + replacement["number"] - 1,
                "flown": replacement["flown"],
                "inPlaceOf": SNOW_SURVEY,
            }
        )
    return sources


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


@functools.cache
def snow_marks() -> tuple[dict, np.ndarray]:
    """The snow results and the map of marks: 0 none, 1 snow that stays, 2 and up a replacement."""
    from PIL import Image  # only this stage's snow step needs it

    snow = json.loads(SNOW.read_text())
    with Image.open(SNOW_MARKS) as picture:
        return snow, np.array(picture, dtype=np.uint8)


def marks_over(area: dict) -> np.ndarray:
    """The snow mark of every 1 m sample of an area."""
    snow, marks = snow_marks()
    side, west, north = (snow["marks"][key] for key in ("squareMeters", "west", "north"))
    rows = np.clip(
        (north - area["north"] + np.arange(area["north"] - area["south"])) // side,
        0,
        marks.shape[0] - 1,
    )
    columns = np.clip(
        (area["west"] - west + np.arange(area["east"] - area["west"])) // side,
        0,
        marks.shape[1] - 1,
    )
    return marks[np.ix_(rows, columns)]


def state_tile(url: str) -> Path:
    """A tile Utah publishes, downloaded once and unpacked. Returns the grid file."""
    folder = HERE / "data" / "state"
    folder.mkdir(parents=True, exist_ok=True)
    packed = folder / Path(url).name
    if not packed.exists():
        for attempt in range(5):
            try:
                with urllib.request.urlopen(url, timeout=120) as response:
                    data = response.read()
                break
            except OSError:
                if attempt == 4:
                    raise
                time.sleep(2**attempt)
        # Written whole or not at all: several cells may want the same tile at once.
        partial = packed.with_name(f"{packed.name}.{os.getpid()}.partial")
        partial.write_bytes(data)
        os.replace(partial, packed)
    with zipfile.ZipFile(packed) as archive:
        name = next(n for n in archive.namelist() if n.lower().endswith((".img", ".asc", ".tif")))
        if not (folder / name).exists():
            partial = folder / f"{name}.{os.getpid()}.partial"
            partial.write_bytes(archive.read(name))
            os.replace(partial, folder / name)
    return folder / name


def read_state_tiles(files: list[dict], area: dict, spacing: int) -> np.ndarray:
    """An older state survey's heights over an area, on the 1 m grid.

    The state's tiles are on the project's grid with corners on whole
    meters. A survey with a height every 2 m is read with a margin of one
    square and filled in to 1 m (core.finer).
    """
    margin = spacing if spacing > 1 else 0
    west = (area["west"] - margin) // spacing * spacing
    north = -((-(area["north"] + margin)) // spacing) * spacing
    east = -((-(area["east"] + margin)) // spacing) * spacing
    south = (area["south"] - margin) // spacing * spacing
    coarse = np.full(
        ((north - south) // spacing, (east - west) // spacing), np.nan, dtype=np.float32
    )
    for file in files:
        if (
            file["west"] >= east
            or file["east"] <= west
            or file["south"] >= north
            or file["north"] <= south
        ):
            continue
        with rasterio.open(state_tile(file["url"])) as source:
            bounds = source.bounds
            corner = (bounds.left, bounds.top)
            if source.res != (spacing, spacing) or any(
                abs(v - round(v)) > 1e-3 or round(v) % spacing for v in corner
            ):
                raise OffGrid(file["url"])
            left, top = round(bounds.left), round(bounds.top)
            column0, row0 = max(west, left), min(north, top)
            column1 = min(east, left + source.width * spacing)
            row1 = max(south, top - source.height * spacing)
            if column1 <= column0 or row1 >= row0:
                continue
            block = source.read(
                1,
                window=Window(
                    (column0 - left) // spacing,
                    (top - row0) // spacing,
                    (column1 - column0) // spacing,
                    (row0 - row1) // spacing,
                ),
            ).astype(np.float32)
            block[(block < -1000) | (block > 9000)] = np.nan
            target = coarse[
                (north - row0) // spacing : (north - row1) // spacing,
                (column0 - west) // spacing : (column1 - west) // spacing,
            ]
            fill = np.isnan(target)
            target[fill] = block[fill]
    fine = finer(coarse, spacing)
    return fine[
        north - area["north"] : north - area["south"], area["west"] - west : area["east"] - west
    ]


def read_stand_ins(
    area: dict, projects: list[str], layers: list[np.ndarray]
) -> tuple[list[str], list[np.ndarray]]:
    """The layers that stand in for the 2020 survey where it flew over snow.

    For each replacement the snow marks name inside the area: the older
    survey's heights, moved by the offset measured between it and the 2020
    survey on bare ground beside the snow, on exactly the marked samples the
    2020 survey would have supplied.
    """
    if SNOW_SURVEY not in projects:
        return [], []
    marks = marks_over(area)
    if marks.max() < 2:
        return [], []
    snow, _ = snow_marks()
    names, stand_ins = [], []
    for replacement in snow["replacements"]:
        marked = marks == replacement["number"]
        if not marked.any():
            continue
        if "tile" in replacement["files"][0]:
            old = read_state_tiles(replacement["files"], area, replacement["spacingMeters"])
        else:
            # One of the USGS projects, read as any source file is.
            old = np.full(marked.shape, np.nan, dtype=np.float32)
            for url in sorted({file["url"] for file in replacement["files"]}):
                piece = read_with_retries({"url": url}, area)
                if piece is not None:
                    fill = np.isnan(old)
                    old[fill] = piece[0][fill]
        # The offset is the 2020 survey minus the older one, stretch by stretch.
        northing = area["north"] - 0.5 - np.arange(marked.shape[0])
        offset = np.full(marked.shape[0], np.nan, dtype=np.float32)
        for stretch in replacement["stretches"]:
            offset[(northing >= stretch["south"]) & (northing < stretch["north"])] = stretch[
                "offset"
            ]
        stand_in = in_place_of(layers, projects.index(SNOW_SURVEY), old + offset[:, None], marked)
        if np.isfinite(stand_in).any():
            names.append(replacement["survey"] + STAND_IN)
            stand_ins.append(stand_in)
    return names, stand_ins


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
    The first two are empty where nothing covers the area. Where the area
    holds ground the 2020 survey flew over snow, the older surveys that stand
    in for it come first, each a layer with data on that ground only.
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
    layers = [layers[i] for i in kept]
    codes = {p: sorted(epsg[p]) for p in projects}
    # Ground flown over snow, taken from an older survey. These layers go first.
    names, stand_ins = read_stand_ins(area, projects, layers)
    codes |= {name: [26912] for name in names}
    return names + projects, stand_ins + layers, codes, off_grid


def build(area: dict, name: str, out_root: Path) -> tuple[np.ndarray, dict, Path]:
    """Builds the mosaic for an area and writes it. Returns the heights (NaN where
    nothing covers), the report and the output folder."""
    sources = load_sources()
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
