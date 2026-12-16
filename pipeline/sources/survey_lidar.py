#!/usr/bin/env python3
"""Survey which USGS 1 m lidar covers the Wasatch box, by reading the data.

ADR 005 says coverage is checked, never assumed: a project can list a 10 km
cell and hold data for only a corner of it. So this script does not trust
the index. For every 1 m elevation file that touches the box it reads a
thinned copy (one sample every 40 m, taken from the file's built-in overviews) and
records where the file really has heights. A file whose overviews look empty
is checked again at full resolution.

It then fills the box from the projects in priority order (see PRIORITY
below): each 40 m square is given to the first project that has data there.
What no project covers is a gap.

It writes wasatch.json next to this file: the box, every project with its
flight dates, and for each 10 km cell which files cover how much of it,
which project supplies how much, and how much is a gap. The mosaic stage
reads that file to know what to download.

Run from the repository root:

    python -m venv .venv && .venv/bin/pip install -r pipeline/sources/requirements.txt
    .venv/bin/python pipeline/sources/survey_lidar.py

It reads only file listings, small metadata files and overviews, a few
megabytes per file, and takes a few minutes.
"""

from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.windows import Window, from_bounds

HERE = Path(__file__).resolve().parent
BUCKET = "https://prd-tnm.s3.amazonaws.com/"
PROJECTS_PREFIX = "StagedProducts/Elevation/1m/Projects/"
CRS = "EPSG:26912"  # NAD83 / UTM zone 12N (ADR 009)

# --- The box ------------------------------------------------------------------
# Every Wasatch resort, Powder Mountain to Sundance (Carson, 2026-12-16), with
# the range crest and the west face above the Salt Lake and Ogden valleys.
# UTM meters, on whole kilometers. In latitude and longitude it runs from
# about 40.34 to 41.44 north and 111.98 to 111.42 west.
BOX = {"west": 418_000, "east": 466_000, "south": 4_465_000, "north": 4_588_000}

# The resorts the box has to hold, with rough base-area positions, checked
# below. Beaver Mountain and Cherry Peak are in the Bear River Range north of
# Logan, not the Wasatch, and are left out on purpose.
RESORTS = {
    "Powder Mountain": (434_700, 4_581_100),
    "Nordic Valley": (427_600, 4_573_500),
    "Snowbasin": (428_200, 4_563_100),
    "Woodward Park City": (450_600, 4_510_600),
    "Park City Mountain": (457_100, 4_500_100),
    "Deer Valley": (459_600, 4_498_600),
    "Solitude": (449_900, 4_496_700),
    "Brighton": (450_700, 4_494_300),
    "Alta": (446_000, 4_493_200),
    "Snowbird": (444_400, 4_492_500),
    "Sundance": (450_100, 4_471_500),
}

CELL = 10_000  # USGS 1 m files come in 10 km cells, named by their north-west corner
THIN = 40  # meters between the samples the survey keeps; divides the cell and the box evenly
READ_PER_THIN = 5  # the files are read at 8 m, five times finer, and thinned

# --- Priority -------------------------------------------------------------------
# Where projects overlap, the first one in this list that has data wins. The
# order is newest first: newer surveys are denser and show the ground as it
# is now. Flight season is not part of the order yet. Some projects were
# partly flown in spring or winter, and whether that put snow under the
# laser on any ground they supply is a question for the mosaic stage (see
# docs/architecture/pipelines/terrain-sources.md). A project that touches
# the box and is not in this list stops the script, so a new project gets a
# deliberate place in the order.
PRIORITY = [
    "UT_2023SaltLakeCo_C24",
    "NV_USFSR4_D23",
    "UT_StatewideNCentral_2020_A20",
    "UT_FEMA_FS_FlamingGorge_2020_B20",
    "UT_FEMAHQ_2018_D18",
    "UT_Central_QL1_B1_2018",
    "UT_Central_QL1_B2_2018",
    "UT_Northern_QL1_2018",
    "UT_GreatSaltLakeQL1_2016",
    "UT_GreatSaltLakeQL2_2016",
    "UT_BearLake_Cache_2016",
    "UT_Wasatch_L5_2014",
    "UT_Wasatch_L4_2013",
    "UT_Wasatch_L3_2013",
    "UT_Area1WasatchFault_2013",
]


def fetch(url: str) -> str:
    """Reads a small text file, trying again when the connection drops."""
    for attempt in range(5):
        try:
            with urllib.request.urlopen(url, timeout=60) as response:
                return response.read().decode(errors="replace")
        except urllib.error.HTTPError:
            raise
        except OSError:
            if attempt == 4:
                raise
            time.sleep(2**attempt)
    raise AssertionError("unreachable")


def list_bucket(prefix: str, delimiter: str | None = None) -> tuple[list[str], list[str]]:
    """Lists a folder of the public bucket. Returns file keys and sub-folder prefixes."""
    keys, folders, token = [], [], None
    while True:
        query = {"list-type": "2", "prefix": prefix}
        if delimiter:
            query["delimiter"] = delimiter
        if token:
            query["continuation-token"] = token
        text = fetch(BUCKET + "?" + urllib.parse.urlencode(query))
        keys += re.findall(r"<Key>([^<]+)</Key>", text)
        folders += re.findall(r"<CommonPrefixes><Prefix>([^<]+)</Prefix>", text)
        more = re.search(r"<NextContinuationToken>([^<]+)<", text)
        if not more:
            return keys, folders
        token = more.group(1)


def cells_in_box() -> list[tuple[int, int]]:
    """The 10 km cells that touch the box, as (x, y) of each cell's name."""
    columns = range(BOX["west"] // CELL, (BOX["east"] - 1) // CELL + 1)
    # A cell is named by its north edge, so the cell holding northing n is n // CELL + 1.
    rows = range(BOX["south"] // CELL + 1, (BOX["north"] - 1) // CELL + 2)
    return [(x, y) for x in columns for y in rows]


def find_files() -> list[dict]:
    """Every 1 m file in the bucket whose name puts it in a cell of the box."""
    _, folders = list_bucket(PROJECTS_PREFIX, "/")
    wanted = set(cells_in_box())
    # Two naming schemes are in use. The older one does not state the UTM
    # zone, so files from other zones match too and are dropped when opened.
    name = re.compile(r"/TIFF/USGS_(?:1M_12|one_meter)_x(\d+)y(\d+)_([^/]+)\.tif$")

    def in_project(folder: str) -> list[dict]:
        found = []
        for prefix in ("USGS_1M_12_x4", "USGS_one_meter_x4"):
            for key in list_bucket(f"{folder}TIFF/{prefix}")[0]:
                match = name.search(key)
                if match and (int(match.group(1)), int(match.group(2))) in wanted:
                    found.append(
                        {
                            "project": match.group(3),
                            "x": int(match.group(1)),
                            "y": int(match.group(2)),
                            "url": BUCKET + key,
                        }
                    )
        return found

    with ThreadPoolExecutor(12) as pool:
        return [file for files in pool.map(in_project, folders) for file in files]


def cell_window(x: int, y: int) -> tuple[int, int, int, int]:
    """The part of a cell inside the box: west, south, east, north."""
    return (
        max(x * CELL, BOX["west"]),
        max((y - 1) * CELL, BOX["south"]),
        min((x + 1) * CELL, BOX["east"]),
        min(y * CELL, BOX["north"]),
    )


def read_mask(file: dict) -> np.ndarray | None:
    """Where the file has heights, on the 40 m grid of its cell's part of the box.

    Returns None for a file that is not in UTM zone 12.
    """
    west, south, east, north = cell_window(file["x"], file["y"])
    width, height = (east - west) // THIN, (north - south) // THIN
    # Without this GDAL lists the bucket folder first, which S3 refuses.
    covered = np.zeros((height, width), dtype=bool)
    # Without this GDAL lists the bucket folder first, which S3 refuses.
    with (
        rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"),
        rasterio.open(file["url"]) as source,
    ):
        if source.crs.to_epsg() not in (26912, 6341):  # NAD83 and NAD83(2011), UTM 12N
            return None
        # The part of the cell's window the file holds, snapped to the 40 m grid.
        left = max(west, west + -(-(source.bounds.left - west) // THIN) * THIN)
        right = min(east, west + (source.bounds.right - west) // THIN * THIN)
        top = min(north, north - -(-(north - source.bounds.top) // THIN) * THIN)
        bottom = max(south, north - (north - source.bounds.bottom) // THIN * THIN)
        if right <= left or top <= bottom:
            return covered
        shape = (int((top - bottom) // THIN), int((right - left) // THIN))
        window = from_bounds(left, bottom, right, top, source.transform)
        # Asking for fewer samples than the window holds makes GDAL read the
        # file's overviews, so only a few megabytes are downloaded. The read
        # is at 8 m and every fifth sample is kept, because in the older
        # projects the coarsest overview (32 m) is empty even where the file
        # is full of data.
        fine = source.read(
            1,
            window=window,
            out_shape=(shape[0] * READ_PER_THIN, shape[1] * READ_PER_THIN),
            masked=True,
            resampling=Resampling.nearest,
        )
        has_data = ~np.ma.getmaskarray(fine)[
            READ_PER_THIN // 2 :: READ_PER_THIN, READ_PER_THIN // 2 :: READ_PER_THIN
        ]
        if not has_data.any():
            # An overview that says "empty" is checked against the real data:
            # 25 small reads at full resolution, spread over the window.
            for row_step in range(1, 10, 2):
                for column_step in range(1, 10, 2):
                    probe = Window(
                        window.col_off + window.width * column_step / 10,
                        window.row_off + window.height * row_step / 10,
                        16,
                        16,
                    )
                    if not np.ma.getmaskarray(source.read(1, window=probe, masked=True)).all():
                        raise SystemExit(f"{file['url']} has data its overviews do not show")
        row, column = int((north - top) // THIN), int((left - west) // THIN)
        covered[row : row + shape[0], column : column + shape[1]] = has_data
    return covered


def flight_dates(file: dict) -> list[str] | None:
    """The first and last flight day, from the metadata file beside one of the project's files."""
    base = file["url"].replace("/TIFF/", "/metadata/").removesuffix(".tif")
    text = None
    for url in (base + ".xml", base + "_meta.xml"):  # newer and older projects
        try:
            text = fetch(url)
            break
        except urllib.error.HTTPError:
            continue
    if text is None:
        return None
    begin = re.search(r"<begdate>(\d{4})(\d{2})(\d{2})</begdate>", text)
    end = re.search(r"<enddate>(\d{4})(\d{2})(\d{2})</enddate>", text)
    if not begin or not end:
        return None
    return ["-".join(begin.groups()), "-".join(end.groups())]


def gap_bounds(gap: np.ndarray, west: int, north: int) -> dict | None:
    """The box around a cell's uncovered squares, so a gap can be found on a map."""
    rows, columns = np.nonzero(gap)
    if rows.size == 0:
        return None
    return {
        "west": west + int(columns.min()) * THIN,
        "east": west + (int(columns.max()) + 1) * THIN,
        "south": north - (int(rows.max()) + 1) * THIN,
        "north": north - int(rows.min()) * THIN,
    }


def main() -> None:
    for resort, (easting, northing) in RESORTS.items():
        inside = BOX["west"] < easting < BOX["east"] and BOX["south"] < northing < BOX["north"]
        if not inside:
            raise SystemExit(f"{resort} is outside the box")

    files = find_files()
    print(f"{len(files)} files are named for cells of the box")
    with ThreadPoolExecutor(8) as pool:
        masks = list(pool.map(read_mask, files))
    files = [{**file, "mask": mask} for file, mask in zip(files, masks) if mask is not None]

    unknown = sorted({file["project"] for file in files} - set(PRIORITY))
    if unknown:
        raise SystemExit(f"Projects with no place in PRIORITY: {', '.join(unknown)}")

    square_km = THIN * THIN / 1e6
    projects: dict[str, dict] = {}
    cells = []
    for x, y in cells_in_box():
        here = sorted(
            (file for file in files if (file["x"], file["y"]) == (x, y)),
            key=lambda file: PRIORITY.index(file["project"]),
        )
        west, south, east, north = cell_window(x, y)
        area = (east - west) * (north - south) / 1e6
        taken = np.zeros(((north - south) // THIN, (east - west) // THIN), dtype=bool)
        sources = []
        for file in here:
            used = file["mask"] & ~taken
            taken |= file["mask"]
            entry = projects.setdefault(
                file["project"],
                {"files": 0, "coversSquareKm": 0.0, "suppliesSquareKm": 0.0, "first": file},
            )
            entry["files"] += 1
            entry["coversSquareKm"] += float(file["mask"].sum()) * square_km
            entry["suppliesSquareKm"] += float(used.sum()) * square_km
            sources.append(
                {
                    "project": file["project"],
                    "url": file["url"],
                    "coversSquareKm": round(float(file["mask"].sum()) * square_km, 1),
                    "suppliesSquareKm": round(float(used.sum()) * square_km, 1),
                }
            )
        cells.append(
            {
                "cell": f"x{x}y{y}",
                "west": west,
                "south": south,
                "east": east,
                "north": north,
                "squareKm": round(area, 1),
                "gapSquareKm": round(float((~taken).sum()) * square_km, 1),
                "gapBounds": gap_bounds(~taken, west, north),
                "sources": sources,
            }
        )

    with ThreadPoolExecutor(8) as pool:
        dates = dict(
            zip(projects, pool.map(flight_dates, [entry["first"] for entry in projects.values()]))
        )

    box_area = (BOX["east"] - BOX["west"]) * (BOX["north"] - BOX["south"]) / 1e6
    gap = sum(cell["gapSquareKm"] for cell in cells)
    result = {
        "description": (
            "Which USGS 3DEP 1 m lidar covers the Wasatch box, measured from the data at"
            f" {THIN} m. Written by pipeline/sources/survey_lidar.py."
        ),
        "crs": CRS,
        "box": BOX,
        "boxSquareKm": round(box_area),
        "gapSquareKm": round(gap, 1),
        "resorts": {name: {"easting": e, "northing": n} for name, (e, n) in RESORTS.items()},
        "projects": [
            {
                "project": name,
                "priority": PRIORITY.index(name) + 1,
                "flown": dates[name],
                "files": projects[name]["files"],
                "coversSquareKm": round(projects[name]["coversSquareKm"]),
                "suppliesSquareKm": round(projects[name]["suppliesSquareKm"]),
            }
            for name in PRIORITY
            if name in projects
        ],
        "cells": cells,
    }
    (HERE / "wasatch.json").write_text(json.dumps(result, indent=2) + "\n")

    print(f"box {box_area:,.0f} km2, gap {gap:,.1f} km2")
    for project in result["projects"]:
        print(
            f"  {project['priority']:2d} {project['project']:34s} {project['flown']}"
            f" files {project['files']:3d} covers {project['coversSquareKm']:5,d}"
            f" supplies {project['suppliesSquareKm']:5,d}"
        )
    for cell in cells:
        if cell["gapSquareKm"] > 0.05:
            print(f"  gap in {cell['cell']}: {cell['gapSquareKm']} of {cell['squareKm']} km2")


if __name__ == "__main__":
    main()
