#!/usr/bin/env python3
"""Look for an older survey of the ground the 2020 survey flew over snow, and measure it.

flight_dates.py maps about 8 square kilometers that the 2020 statewide survey
flew while late snow lay on them. The terrain holds the snow surface there.
This script asks whether any other survey measured the same ground bare, and
whether that survey is good enough to use in its place.

1. Which surveys reach the snow. Two kinds are looked at:
     - the other USGS 1 m projects in wasatch.json, which the mosaic ranks
       below the 2020 survey because they are older;
     - the surveys Utah publishes itself and USGS never made 1 m files from:
       2006 (Wasatch Front, 2 m) and 2011 (Ogden Valley and others, 1 m).
       Their tile lists come from the state's lidar index.
2. How well each agrees with the 2020 survey on bare ground. Within 200 m of
   the snow, on ground the satellite saw as bare, the two surveys measured
   the same thing nine or fourteen years apart. The middle of the difference
   is the offset between them, and its spread is the most that can be asked
   of the older survey as a replacement.
3. How far the 2020 survey stands above it on the snow. With the offset
   taken off, that is the depth of the snow on the day of the flight.

4. Which survey may replace which snow. A survey flown over a winter may
   have been on snow itself, so each is judged stretch by stretch of the
   crest, by the rule written beside ABOVE below.

It writes two files next to this one. snow-sources-2020.json has every
survey with what it covers, its agreement and the depth it shows, and the
replacements with the files they are made from. snow-2020.png is the box at
20 m a pixel: 0 where there was no snow, 1 where the snow stays in the
terrain, and from 2 up the number of the survey that replaces it.

Run flight_dates.py first, then from the repository root:

    .venv/bin/python pipeline/sources/snow_sources.py

It downloads about 300 MB into pipeline/sources/data/ and takes about ten
minutes.
"""

from __future__ import annotations

import json
import urllib.parse
import warnings
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import rasterio
from PIL import Image
from rasterio.windows import from_bounds

from flight_dates import DATA, FINE, HERE, STRETCHES, SURVEY, fetch

# Utah's index of every lidar tile it publishes, with the folder each is in.
STATE_INDEX = (
    "https://services1.arcgis.com/99lidPhWCzftIe9K/ArcGIS/rest/services/Lidar/FeatureServer/0/query"
)

# The state's surveys older than 2020 that USGS has no 1 m files for. "flown"
# is from each survey's own report or metadata.
STATE_SURVEYS = [
    {
        "survey": "Utah 2011, Ogden Valley",
        "index": "LiDAR2011_1m_OgdenValley_DEM_Tiles",
        "spacing": 1,
        "flown": ["2011-09-23", "2011-09-23"],
        "geoid": "GEOID09",
    },
    {
        "survey": "Utah 2011, Ogden FEMA",
        "index": "LiDAR2011_1m_OgdenFEMA_DEM_Tiles",
        "spacing": 1,
        "flown": ["2011-11-18", "2011-11-18"],
        "geoid": "GEOID09",
    },
    {
        "survey": "Utah 2006, Wasatch Front 2 m",
        "index": "LiDAR2006_2m_BareEarth_Tiles",
        "spacing": 2,
        "flown": ["2006-10-14", "2007-05-15"],
        "geoid": "GEOID03",
    },
    {
        "survey": "Utah 2006, Wasatch Front 1.25 m",
        "index": "LiDAR2006_1_25m_BareEarth_Tiles",
        "spacing": 1.25,
        "flown": ["2006-10-14", "2007-05-15"],
        "geoid": "GEOID03",
    },
]

NEAR = 200  # meters: bare ground this close to the snow is the control
# An older survey replaces the 2020 survey on a stretch of snow when both hold:
#   - it was not on snow itself: under a tenth of its samples stand more than
#     25 cm above the 2020 snow surface (25 cm is past what two surveys of
#     bare ground differ by on three samples in four);
#   - it is worth it: at the median the 2020 surface stands at least 25 cm above it.
ABOVE = 0.25
ABOVE_AT_MOST = 0.10
WORTH = 0.25
# The satellite's snow line is drawn on 20 m squares and the snow does not stop
# at it. A replacement grows this many squares past the line, into squares
# where the 2020 survey still stands more than ABOVE over the older one.
GROW = 3
SNOW_FLOOR = 2000  # as in flight_dates.py
PERCENTILES = (5, 25, 50, 75, 95)


def state_tiles(index: str, box: dict) -> list[dict]:
    """The tiles of one state product inside the box: name, download address and bounds."""
    tiles, offset = [], 0
    while True:
        query = urllib.parse.urlencode(
            {
                "where": f"TILE_INDEX='{index}'",
                "geometry": f"{box['west']},{box['south']},{box['east']},{box['north']}",
                "geometryType": "esriGeometryEnvelope",
                "inSR": 26912,
                "outSR": 26912,
                "spatialRel": "esriSpatialRelIntersects",
                "outFields": "TILE,PATH,EXT",
                "returnGeometry": "true",
                "resultOffset": offset,
                "f": "json",
            }
        )
        page = json.loads(fetch(f"{STATE_INDEX}?{query}"))
        for feature in page.get("features", []):
            ring = np.array(feature["geometry"]["rings"][0])
            a = feature["attributes"]
            tiles.append(
                {
                    "tile": a["TILE"],
                    "url": f"{a['PATH']}{a['TILE']}{a['EXT']}",
                    # Outlines are drawn to the meter; the grids themselves are read later.
                    "west": int(round(ring[:, 0].min())),
                    "east": int(round(ring[:, 0].max())),
                    "south": int(round(ring[:, 1].min())),
                    "north": int(round(ring[:, 1].max())),
                }
            )
        if not page.get("exceededTransferLimit"):
            return tiles
        offset += len(page["features"])


def open_state_tile(tile: dict) -> rasterio.DatasetReader:
    """Downloads a state tile once and opens the grid inside its zip."""
    folder = DATA / "state"
    folder.mkdir(parents=True, exist_ok=True)
    packed = folder / Path(tile["url"]).name
    if not packed.exists():
        packed.write_bytes(fetch(tile["url"]))
    with zipfile.ZipFile(packed) as archive:
        name = next(n for n in archive.namelist() if n.lower().endswith((".img", ".asc", ".tif")))
        if not (folder / name).exists():
            archive.extract(name, folder)
    return rasterio.open(folder / name)


def read_bounds(file: rasterio.DatasetReader, west, south, east, north) -> np.ndarray:
    """Heights of a rectangle from an open file, NaN where the file has none."""
    data = file.read(
        1,
        window=from_bounds(west, south, east, north, file.transform),
        boundless=True,
        fill_value=-999999,
    ).astype(np.float32)
    data[(data < -1000) | (data > 9000)] = np.nan
    if file.nodata is not None:
        data[data == np.float32(file.nodata)] = np.nan
    return data


def on_grid(mask: np.ndarray, box: dict, west, north, rows, columns, spacing) -> np.ndarray:
    """A 20 m mask of the box, looked up at the centers of a finer grid's samples."""
    y = ((box["north"] - north) + (np.arange(rows) + 0.5) * spacing) // FINE
    x = ((west - box["west"]) + (np.arange(columns) + 0.5) * spacing) // FINE
    inside_y = (y >= 0) & (y < mask.shape[0])
    inside_x = (x >= 0) & (x < mask.shape[1])
    out = np.zeros((rows, columns), dtype=bool)
    out[np.ix_(inside_y, inside_x)] = mask[np.ix_(y[inside_y].astype(int), x[inside_x].astype(int))]
    return out


def spread(mask: np.ndarray, squares: int) -> np.ndarray:
    """A mask grown by a number of squares in every direction."""
    out = mask.copy()
    for _ in range(squares):
        grown = out.copy()
        grown[1:] |= out[:-1]
        grown[:-1] |= out[1:]
        grown[:, 1:] |= out[:, :-1]
        grown[:, :-1] |= out[:, 1:]
        out = grown
    return out


def stats(values: np.ndarray) -> dict | None:
    if values.size == 0:
        return None
    p = np.percentile(values, PERCENTILES)
    return {f"p{q}": round(float(v), 2) for q, v in zip(PERCENTILES, p)}


class Survey:
    """What one older survey shows under the snow, added up over its files."""

    def __init__(self, name: str, spacing: float, flown, geoid, source: str):
        self.name, self.spacing, self.flown, self.geoid, self.source = (
            name,
            spacing,
            flown,
            geoid,
            source,
        )
        self.files: list[dict] = []
        self.control: list[np.ndarray] = []
        self.snow: list[np.ndarray] = []
        self.snow_northing: list[np.ndarray] = []
        self.control_northing: list[np.ndarray] = []
        self.covered = None  # 20 m mask of the box: snow squares this survey has data for
        self.above = None  # 20 m grid of the box: median of 2020 minus this survey per square
        self.newest = max(flown) if flown else ""

    def add(self, entry, old, new, box, masks, west, north):
        """One file: `old` is this survey and `new` the 2020 survey, on the same grid."""
        rows, columns = old.shape
        grid = lambda mask: on_grid(
            mask, box, west, north, rows, columns, self.spacing
        )  # noqa: E731
        both = ~np.isnan(old) & ~np.isnan(new) & grid(masks["ours"])
        snow = both & grid(masks["nearest"])
        if not snow.any():
            return
        control = both & grid(masks["control"])
        difference = new - old
        self.squares(difference, both, box, west, north)
        self.control.append(difference[control])
        self.control_northing.append(north - (np.nonzero(control)[0] + 0.5) * self.spacing)
        self.snow.append(difference[snow])
        northing = north - (np.nonzero(snow)[0] + 0.5) * self.spacing
        self.snow_northing.append(northing)
        if self.covered is None:
            self.covered = np.zeros(masks["nearest"].shape, dtype=bool)
        # A 20 m square counts as covered when over half of its samples are.
        y = (((box["north"] - north) + (np.nonzero(snow)[0] + 0.5) * self.spacing) // FINE).astype(
            int
        )
        x = (((west - box["west"]) + (np.nonzero(snow)[1] + 0.5) * self.spacing) // FINE).astype(
            int
        )
        count = np.zeros(self.covered.shape, dtype=np.int32)
        np.add.at(count, (y, x), 1)
        self.covered |= count > (FINE / self.spacing) ** 2 / 2
        self.files.append(
            {**entry, "snowSquareKm": round(float(snow.sum()) * self.spacing**2 / 1e6, 3)}
        )

    def squares(self, difference, both, box, west, north):
        """Median difference of each 20 m square more than half of whose samples have one."""
        if self.above is None:
            self.above = np.full(
                (
                    (box["north"] - box["south"]) // FINE,
                    (box["east"] - box["west"]) // FINE,
                ),
                np.nan,
                dtype=np.float32,
            )
        y, x = np.nonzero(both)
        row = (((box["north"] - north) + (y + 0.5) * self.spacing) // FINE).astype(np.int64)
        column = (((west - box["west"]) + (x + 0.5) * self.spacing) // FINE).astype(np.int64)
        inside = (
            (row >= 0)
            & (row < self.above.shape[0])
            & (column >= 0)
            & (column < self.above.shape[1])
        )
        key = row[inside] * self.above.shape[1] + column[inside]
        values = difference[both][inside]
        order = np.lexsort((values, key))
        key, values = key[order], values[order]
        first = np.flatnonzero(np.r_[True, key[1:] != key[:-1]])
        count = np.diff(np.r_[first, len(key)])
        enough = count > (FINE / self.spacing) ** 2 / 2
        middle = (values[first + (count - 1) // 2] + values[first + count // 2]) / 2
        self.above.flat[key[first][enough]] = middle[enough]

    def report(self, box: dict, masks: dict) -> dict | None:
        if not self.files:
            return None
        control = np.concatenate(self.control)
        snow = np.concatenate(self.snow)
        northing = np.concatenate(self.snow_northing)
        control_northing = np.concatenate(self.control_northing)
        offset = float(np.median(control)) if control.size else 0.0
        depth = snow - offset
        square_km = FINE * FINE / 1e6
        by_stretch = []
        for name, south, north in STRETCHES:
            rows = slice((box["north"] - north) // FINE, (box["north"] - south) // FINE)
            here = (northing >= south) & (northing < north)
            if not here.any():
                continue
            # The offset is measured again for each stretch: a survey flown in
            # blocks need not sit the same distance from the 2020 survey in all of them.
            beside = control[(control_northing >= south) & (control_northing < north)]
            local = float(np.median(beside)) if beside.size else offset
            by_stretch.append(
                {
                    "name": name,
                    "snowSquareKm": round(float(masks["nearest"][rows].sum()) * square_km, 2),
                    "coveredSquareKm": round(float(self.covered[rows].sum()) * square_km, 2),
                    "offset": round(local, 2),
                    "bareSpread": stats(beside - local),
                    "depth": stats(snow[here] - local),
                    "over50cm": round(float((snow[here] - local > 0.5).mean()), 2),
                    "olderStandsAbove": round(float((snow[here] - local < -ABOVE).mean()), 2),
                }
            )
            last = by_stretch[-1]
            last["use"] = bool(
                last["coveredSquareKm"] > 0
                and last["olderStandsAbove"] < ABOVE_AT_MOST
                and last["depth"]["p50"] >= WORTH
            )
        return {
            "survey": self.name,
            "source": self.source,
            "spacingMeters": self.spacing,
            "flown": self.flown,
            "geoid": self.geoid,
            "coversSnowSquareKm": round(float(self.covered.sum()) * square_km, 2),
            "onBareGround": {
                "comparedSquareKm": round(control.size * self.spacing**2 / 1e6, 2),
                "offset": round(offset, 2),
                "spread": stats(control - offset),
                "within25cm": round(float((np.abs(control - offset) < 0.25).mean()), 2),
            },
            "onSnow": {
                "comparedSquareKm": round(snow.size * self.spacing**2 / 1e6, 2),
                "depth": stats(depth),
                "over25cm": round(float((depth > 0.25).mean()), 2),
                "over50cm": round(float((depth > 0.5).mean()), 2),
                "over1m": round(float((depth > 1).mean()), 2),
                "over2m": round(float((depth > 2).mean()), 3),
            },
            "stretches": by_stretch,
            "files": sorted(self.files, key=lambda f: f["url"]),
        }


def coarser(heights: np.ndarray, factor: int) -> np.ndarray:
    """1 m heights averaged onto a grid `factor` meters wide."""
    rows, columns = heights.shape[0] // factor, heights.shape[1] // factor
    blocks = heights[: rows * factor, : columns * factor].reshape(rows, factor, columns, factor)
    if factor == 1:
        return heights
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)  # a block with no heights stays NaN
        return np.nanmean(blocks, axis=(1, 3))


def main() -> None:
    sources = json.loads((HERE / "wasatch.json").read_text())
    box = sources["box"]
    cache = DATA / "snow-20m.npz"
    if not cache.exists():
        raise SystemExit("run flight_dates.py first: it writes the snow masks this script reads")
    masks = dict(np.load(cache))
    masks["control"] = spread(masks["nearest"], NEAR // FINE) & ~masks["most"] & masks["ours"]
    rank = {p["project"]: p["priority"] for p in sources["projects"]}
    flown = {p["project"]: p["flown"] for p in sources["projects"]}
    square_km = FINE * FINE / 1e6

    def has_snow(west, south, east, north) -> bool:
        rows = slice(max(0, (box["north"] - north) // FINE), max(0, (box["north"] - south) // FINE))
        columns = slice(max(0, (west - box["west"]) // FINE), max(0, (east - box["west"]) // FINE))
        return bool(masks["nearest"][rows, columns].any())

    def new_heights(west, south, east, north) -> np.ndarray:
        """The 2020 survey's own 1 m heights of a rectangle inside one 10 km cell."""
        cell = next(
            c
            for c in sources["cells"]
            if c["west"] <= west
            and east <= c["east"]
            and c["south"] <= south
            and north <= c["north"]
        )
        source = next(s for s in cell["sources"] if s["project"] == SURVEY)
        with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"), rasterio.open(
            source["url"]
        ) as f:
            return read_bounds(f, west, south, east, north)

    surveys: dict[str, Survey] = {}

    # --- The other USGS 1 m projects, in 2 km pieces so memory stays small ---
    jobs = []
    for cell in sources["cells"]:
        older = [s for s in cell["sources"] if rank[s["project"]] > rank[SURVEY]]
        for west in range(cell["west"], cell["east"], 2000):
            for south in range(cell["south"], cell["north"], 2000):
                if has_snow(west, south, west + 2000, south + 2000):
                    jobs += [(s, west, south) for s in older]

    def usgs(job):
        source, west, south = job
        with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"), rasterio.open(
            source["url"]
        ) as f:
            old = read_bounds(f, west, south, west + 2000, south + 2000)
        if np.isnan(old).all():
            return None
        return source, west, south, old, new_heights(west, south, west + 2000, south + 2000)

    with ThreadPoolExecutor(6) as pool:
        for piece in pool.map(usgs, jobs):
            if piece is None:
                continue
            source, west, south, old, new = piece
            survey = surveys.setdefault(
                source["project"],
                Survey(source["project"], 1, flown[source["project"]], None, "USGS 3DEP 1 m"),
            )
            entry = {
                "url": source["url"],
                "west": west,
                "south": south,
                "east": west + 2000,
                "north": south + 2000,
            }
            survey.add(entry, old, new, box, masks, west, south + 2000)

    # --- The state's own older surveys ---
    for product in STATE_SURVEYS:
        tiles = [
            t
            for t in state_tiles(product["index"], box)
            if has_snow(t["west"], t["south"], t["east"], t["north"])
        ]
        print(f"{product['survey']}: {len(tiles)} tiles reach the snow")
        if product["spacing"] != int(product["spacing"]):
            # A grid that does not divide the 1 m grid would have to be resampled
            # to be compared sample for sample. Reported, not measured.
            if tiles:
                print("  not on a whole-meter grid, not measured")
            continue
        factor = int(product["spacing"])

        def state(tile, factor=factor):
            with open_state_tile(tile) as f:
                b = f.bounds
                west, south, east, north = (
                    int(round(v)) for v in (b.left, b.bottom, b.right, b.top)
                )
                if (f.res[0], f.res[1]) != (factor, factor) or (west % factor, north % factor) != (
                    0,
                    0,
                ):
                    raise SystemExit(f"{tile['tile']} is not on the {factor} m grid: {f.res} {b}")
                old = f.read(1).astype(np.float32)
                old[(old < -1000) | (old > 9000)] = np.nan
            # Clip to the box and to one 10 km cell at a time is not needed:
            # the state's 2 km tiles nest inside the 10 km cells.
            west_in, east_in = max(west, box["west"]), min(east, box["east"])
            south_in, north_in = max(south, box["south"]), min(north, box["north"])
            old = old[
                (north - north_in) // factor : (north - south_in) // factor,
                (west_in - west) // factor : (east_in - west) // factor,
            ]
            new = coarser(new_heights(west_in, south_in, east_in, north_in), factor)
            return tile, old, new, west_in, north_in

        survey = Survey(
            product["survey"], factor, product["flown"], product["geoid"], "Utah UGRC download"
        )
        with ThreadPoolExecutor(6) as pool:
            for tile, old, new, west, north in pool.map(state, tiles):
                survey.add(tile, old, new, box, masks, west, north)
        surveys[product["survey"]] = survey

    reports = [r for r in (s.report(box, masks) for s in surveys.values()) if r]
    reports.sort(key=lambda r: -r["coversSnowSquareKm"])
    any_cover = np.zeros(masks["nearest"].shape, dtype=bool)
    for survey in surveys.values():
        if survey.covered is not None:
            any_cover |= survey.covered

    # Which survey replaces each snow square: the newest that passes for its
    # stretch. 0 is no snow, 1 is snow that stays, 2 and up are the surveys
    # in `replacements`.
    marks = masks["nearest"].astype(np.uint8)
    replacements = []
    passing = sorted(
        (r for r in reports if any(s["use"] for s in r["stretches"])),
        key=lambda r: max(r["flown"]),
    )
    for report in passing:  # oldest first, so a newer survey is written over it
        number = len(replacements) + 2
        covered = surveys[report["survey"]].covered
        stretches = []
        for stretch in report["stretches"]:
            if not stretch["use"]:
                continue
            south, north = next((s, n) for name, s, n in STRETCHES if name == stretch["name"])
            rows = slice((box["north"] - north) // FINE, (box["north"] - south) // FINE)
            marks[rows][covered[rows]] = number
            # Past the satellite's snow line: squares the 2020 survey flew in
            # the same days and where it still stands over the older survey.
            above = surveys[report["survey"]].above[rows] - stretch["offset"]
            may = (above > ABOVE) & masks["ours"][rows] & masks["early"][rows]
            grown = 0
            for _ in range(GROW):
                more = spread(marks[rows] == number, 1) & may & (marks[rows] == 0)
                marks[rows][more] = number
                grown += int(more.sum())
            stretches.append(
                {
                    "name": stretch["name"],
                    "south": south,
                    "north": north,
                    "offset": stretch["offset"],
                    "grownSquareKm": round(grown * square_km, 2),
                }
            )
        replacements.append(
            {
                "number": number,
                "survey": report["survey"],
                "spacingMeters": report["spacingMeters"],
                "flown": report["flown"],
                "stretches": stretches,
                "files": report["files"],
            }
        )
    for replacement in replacements:
        replacement["squareKm"] = round(
            float((marks == replacement["number"]).sum()) * square_km, 2
        )
    palette = [255, 255, 255, 220, 30, 30, 30, 90, 200, 40, 160, 90, 150, 60, 190, 230, 150, 20]
    image = Image.fromarray(marks, mode="P")
    image.putpalette(palette + [0] * (768 - len(palette)))
    image.save(HERE / "snow-2020.png", optimize=True)
    result = {
        "description": (
            "Older surveys of the ground UT_StatewideNCentral_2020_A20 flew over snow: what each"
            " covers, how it agrees with the 2020 survey on bare ground beside the snow, and how"
            " far the 2020 survey stands above it on the snow. Written by"
            " pipeline/sources/snow_sources.py. Heights in meters, differences are 2020 minus older."
        ),
        "snowSquareKm": round(float(masks["nearest"].sum()) * square_km, 2),
        "coveredByAnOlderSurveySquareKm": round(float(any_cover.sum()) * square_km, 2),
        "stretches": [
            {
                "name": name,
                "snowSquareKm": round(float(masks["nearest"][rows].sum()) * square_km, 2),
                "coveredSquareKm": round(float(any_cover[rows].sum()) * square_km, 2),
            }
            for name, south, north in STRETCHES
            for rows in [slice((box["north"] - north) // FINE, (box["north"] - south) // FINE)]
        ],
        "controlWithinMeters": NEAR,
        "rule": {
            "olderStandsAboveBy": ABOVE,
            "onAtMost": ABOVE_AT_MOST,
            "medianDepthAtLeast": WORTH,
            "growsPastTheSnowLineBySquares": GROW,
        },
        "marks": {
            "file": "snow-2020.png",
            "squareMeters": FINE,
            "west": box["west"],
            "north": box["north"],
            "values": "0 no snow, 1 snow that stays in the terrain, 2 and up the number of the replacement",
            "staysSquareKm": round(float((marks == 1).sum()) * square_km, 2),
            "replacedSquareKm": round(float((marks > 1).sum()) * square_km, 2),
        },
        "replacements": replacements,
        "surveys": reports,
    }
    (HERE / "snow-sources-2020.json").write_text(json.dumps(result, indent=2) + "\n")
    print(
        f"older surveys cover {result['coveredByAnOlderSurveySquareKm']} of"
        f" {result['snowSquareKm']} km2 of snow"
    )
    for r in reports:
        print(
            f"  {r['survey']}: {r['coversSnowSquareKm']} km2, offset {r['onBareGround']['offset']:+.2f} m,"
            f" bare spread {r['onBareGround']['spread']}, depth {r['onSnow']['depth']}"
        )


if __name__ == "__main__":
    main()
