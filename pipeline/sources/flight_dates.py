#!/usr/bin/env python3
"""Date the 2020 statewide survey's flights over the Wasatch box, and look for snow under them.

A lidar flight over snow measures the snow. The 2020 statewide survey
(UT_StatewideNCentral_2020_A20) supplies more of the box than any other, and
its metadata gives one date range for the whole project, which starts in
April. This script finds the day each part of the box was really flown and
what was on the ground that day.

1. Where the survey supplies the ground. The same thinned read the source
   survey makes (survey_lidar.py), this time keeping the heights: one sample
   every 40 m, filled from the projects in priority order.
2. When each part was flown. The contractor delivered the outline of every
   swath (one pass of the aircraft) with its start and end time. USGS
   publishes that file beside the point clouds. All of the box lies in work
   unit 2 of the project.
3. Whether there was snow. Sentinel-2 satellite scenes from the clear days
   before and after each flight, read at 20 m. A pixel is snow when its
   normalized difference snow index is over 0.4 and it is bright in the near
   infrared, the usual rule.
4. How deep, roughly. Daily snow depth at the SNOTEL stations in the box.

It writes flight-dates-2020.json next to this file, and with --picture a map
for the docs. swath_check.py checks step 2 against the point clouds
themselves and measures the snow where one spot was flown twice.
snow_sources.py looks for older surveys of the ground that was under snow.

Run from the repository root:

    python -m venv .venv && .venv/bin/pip install -r pipeline/sources/requirements.txt
    .venv/bin/python pipeline/sources/flight_dates.py --picture flight-days.jpg

It downloads about 150 MB and takes a few minutes.
"""

from __future__ import annotations

import argparse
import datetime
import json
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import rasterio
import shapefile  # pyshp
from rasterio.enums import Resampling
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.warp import transform
from rasterio.windows import from_bounds

HERE = Path(__file__).resolve().parent
DATA = HERE / "data"  # downloads, not in git
SURVEY = "UT_StatewideNCentral_2020_A20"
WORK_UNIT = "UT_StatewideNCentral_2_2020"
SWATHS_URL = (
    "https://rockyweb.usgs.gov/vdelivery/Datasets/Staged/Elevation/metadata/"
    f"{SURVEY}/{WORK_UNIT}/spatial_metadata/contractor_provided/QL1_UTM12_Swaths"
)
STAC = "https://earth-search.aws.element84.com/v1/search"
SNOTEL = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/"

THIN = 40  # meters between height samples, as in survey_lidar.py
READ_PER_THIN = 5
FINE = 20  # meters, the grid of the satellite's snow bands and of everything counted here

# GPS time in the files is seconds since 1980-01-06 less a billion, and has
# run 18 seconds ahead of UTC since 2017. Utah in summer is six hours behind UTC.
GPS_EPOCH = datetime.datetime(1980, 1, 6)
GPS_OFFSET = 1_000_000_000 - 18
LOCAL = datetime.timedelta(hours=-6)

# Satellite scenes that are clear over the box, as Sentinel-2 names them. A
# flight is compared with the last one on or before its day and the first one
# on or after. From late May the snow only melts, apart from a storm on June
# 6 to 9 whose snow was gone from every station by the morning of the 12th. So
# the earlier scene is the most snow there can have been under a flight and
# the later is the least.
SCENES = ["20200527", "20200601", "20200611", "20200621", "20200706", "20200721"]
SNOW_INDEX = 0.4
SNOW_NEAR_INFRARED = 1100  # reflectance of 0.11, in the files' units
# Scene classes that hide the ground: cloud shadow, cloud (two kinds), cirrus.
HIDDEN = (3, 8, 9, 10)
# Open water can pass the snow rule. No station below 2,300 m had snow by the
# first flight, so nothing below this height is counted as snow.
SNOW_FLOOR = 2000

BANDS = [(lo, lo + 250) for lo in range(1250, 3500, 250)]
PERIODS = [
    ("May 29 to June 5", "2020-05-29", "2020-06-05"),
    ("June 12 to 14", "2020-06-12", "2020-06-14"),
    ("July 19 to 23", "2020-07-19", "2020-07-23"),
]

# Summits and ridges on ground the survey supplies, to say in words when each was flown.
PLACES = {
    "Willard Peak": (41.3830, -111.9744),
    "Mount Ogden (Snowbasin)": (41.2000, -111.8816),
    "Thurston Peak": (41.0830, -111.8527),
    "Francis Peak": (41.0333, -111.8380),
    "Bountiful Peak": (40.9577, -111.8177),
    "Grandview Peak": (40.8480, -111.7460),
    "Murdock Peak (Park City ridgeline)": (40.6980, -111.5980),
    "Ninety-Nine 90 (Park City ridgeline)": (40.6590, -111.5930),
    "Gobblers Knob": (40.6710, -111.6830),
    "Mount Raymond": (40.6594, -111.7036),
    "Reynolds Peak": (40.6627, -111.6457),
    "Kessler Peak": (40.6267, -111.6695),
}

# The crest of the range in stretches, by northing, to say where the snow was.
STRETCHES = [
    ("Willard Peak and Ben Lomond, north of North Ogden Pass", 4_573_000, 4_588_000),
    ("Ogden Canyon to North Ogden Pass", 4_566_000, 4_573_000),
    ("Mount Ogden, from Weber Canyon to Ogden Canyon", 4_553_000, 4_566_000),
    ("Bountiful Peak to Thurston Peak and on to Weber Canyon", 4_530_000, 4_553_000),
    ("Sessions Mountains, City Creek to Bountiful Peak", 4_515_000, 4_530_000),
    ("Mill Creek, the Cottonwoods and south", 4_465_000, 4_515_000),
]

# SNOTEL stations in or beside the box above 2,300 m that were running in 2020.
STATIONS = ["332", "474", "971", "596", "856", "628", "814", "366", "766", "820", "634"]


def fetch(url: str, data: bytes | None = None) -> bytes:
    """Reads a URL, trying again when the connection drops."""
    request = urllib.request.Request(url, data=data)
    if data:
        request.add_header("Content-Type", "application/json")
    for attempt in range(5):
        try:
            with urllib.request.urlopen(request, timeout=120) as response:
                return response.read()
        except urllib.error.HTTPError:
            raise
        except OSError:
            if attempt == 4:
                raise
            time.sleep(2**attempt)
    raise AssertionError("unreachable")


def local_day(gps_seconds: float) -> str:
    """The day in Utah on which a GPS time fell."""
    moment = GPS_EPOCH + datetime.timedelta(seconds=gps_seconds + GPS_OFFSET) + LOCAL
    return moment.date().isoformat()


def finer(grid: np.ndarray) -> np.ndarray:
    """A 40 m grid repeated onto the 20 m grid."""
    return np.repeat(np.repeat(grid, THIN // FINE, 0), THIN // FINE, 1)


# --- 1. Where the survey supplies the ground --------------------------------------


def heights_and_supplier(sources: dict) -> tuple[np.ndarray, np.ndarray]:
    """Height and the priority of the project that supplies it, every 40 m over the box."""
    box = sources["box"]
    priority = {project["project"]: project["priority"] for project in sources["projects"]}
    shape = ((box["north"] - box["south"]) // THIN, (box["east"] - box["west"]) // THIN)
    height = np.full(shape, np.nan, dtype=np.float32)
    supplier = np.zeros(shape, dtype=np.uint8)

    def read(job: tuple[dict, dict]):
        cell, source = job
        west, south, east, north = cell["west"], cell["south"], cell["east"], cell["north"]
        for attempt in range(5):
            try:
                with (
                    rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"),
                    rasterio.open(source["url"]) as file,
                ):
                    # The part of the cell the file holds, snapped to the 40 m grid.
                    left = max(west, west + -(-(file.bounds.left - west) // THIN) * THIN)
                    right = min(east, west + (file.bounds.right - west) // THIN * THIN)
                    top = min(north, north - -(-(north - file.bounds.top) // THIN) * THIN)
                    bottom = max(south, north - (north - file.bounds.bottom) // THIN * THIN)
                    if right <= left or top <= bottom:
                        return None
                    rows, columns = int((top - bottom) // THIN), int((right - left) // THIN)
                    # Read at 8 m from the overviews and keep every fifth sample,
                    # exactly as the source survey does.
                    fine = file.read(
                        1,
                        window=from_bounds(left, bottom, right, top, file.transform),
                        out_shape=(rows * READ_PER_THIN, columns * READ_PER_THIN),
                        masked=True,
                        resampling=Resampling.nearest,
                    )
                    kept = fine[
                        READ_PER_THIN // 2 :: READ_PER_THIN, READ_PER_THIN // 2 :: READ_PER_THIN
                    ]
                    row = int((box["north"] - top) // THIN)
                    column = int((left - box["west"]) // THIN)
                    return (
                        priority[source["project"]],
                        row,
                        column,
                        kept.astype(np.float32).filled(np.nan),
                    )
            except OSError:
                if attempt == 4:
                    raise
                time.sleep(2**attempt)

    jobs = [(cell, source) for cell in sources["cells"] for source in cell["sources"]]
    with ThreadPoolExecutor(8) as pool:
        pieces = [piece for piece in pool.map(read, jobs) if piece is not None]
    for rank, row, column, values in sorted(pieces, key=lambda piece: piece[0]):
        rows, columns = values.shape
        here = (slice(row, row + rows), slice(column, column + columns))
        fill = ~np.isnan(values) & (supplier[here] == 0)
        height[here][fill] = values[fill]
        supplier[here][fill] = rank
    return height, supplier


# --- 2. When each part was flown --------------------------------------------------


def read_swaths() -> shapefile.Reader:
    """The contractor's swath outlines, downloaded once."""
    DATA.mkdir(exist_ok=True)
    for extension in ("shp", "shx", "dbf"):
        path = DATA / f"swaths-2020.{extension}"
        if not path.exists():
            path.write_bytes(fetch(f"{SWATHS_URL}.{extension}"))
    return shapefile.Reader(str(DATA / "swaths-2020"))


def flown_by_day(box: dict) -> tuple[dict[str, np.ndarray], dict[str, int]]:
    """For each day, the 20 m squares of the box inside a swath flown that day."""
    shape = ((box["north"] - box["south"]) // FINE, (box["east"] - box["west"]) // FINE)
    grid = from_origin(box["west"], box["north"], FINE, FINE)
    flown: dict[str, np.ndarray] = {}
    count: dict[str, int] = {}
    swaths = read_swaths()
    for record, outline in zip(swaths.records(), swaths.shapes()):
        day = local_day(record["StartGPS"])
        if local_day(record["EndGPS"]) != day:
            raise SystemExit(f"swath {record['PointSrcId']} runs past midnight")
        inside = rasterize(
            [outline.__geo_interface__], out_shape=shape, transform=grid, dtype="uint8"
        ).astype(bool)
        if inside.any():
            flown[day] = flown.get(day, np.zeros(shape, dtype=bool)) | inside
            count[day] = count.get(day, 0) + 1
    return dict(sorted(flown.items())), count


# --- 3. Whether there was snow ----------------------------------------------------


def read_scene(day: str, box: dict) -> tuple[np.ndarray, np.ndarray]:
    """Snow, and where the ground cannot be seen, on the 20 m grid for one satellite pass."""
    cache = DATA / f"sentinel2-{day}.npz"
    if cache.exists():
        saved = np.load(cache)
        return saved["snow"], saved["hidden"]
    west, east = box["west"], box["east"]
    shape = ((box["north"] - box["south"]) // FINE, (east - west) // FINE)
    # The box lies across two of the satellite's 110 km tiles.
    query = {
        "collections": ["sentinel-2-l2a"],
        "bbox": [-111.98, 40.34, -111.42, 41.44],
        "datetime": f"{scene_label(day)}T00:00:00Z/{scene_label(day)}T23:59:59Z",
        "limit": 20,
    }
    found = json.loads(fetch(STAC, json.dumps(query).encode()))["features"]
    tiles = {}
    for feature in sorted(found, key=lambda feature: feature["id"]):
        tiles.setdefault(feature["id"].split("_")[1], feature)  # one processing of each tile
    if sorted(tiles) != ["12TVK", "12TVL"]:
        raise SystemExit(f"scene {day}: expected tiles 12TVK and 12TVL, found {sorted(tiles)}")

    def band(job: tuple[str, str]) -> np.ndarray:
        tile, name = job
        out = np.zeros(shape, dtype=np.uint16)
        with (
            rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", AWS_NO_SIGN_REQUEST="YES"),
            rasterio.open(tiles[tile]["assets"][name]["href"]) as file,
        ):
            # WGS 84 UTM zone 12, which is within a meter or two of the box's NAD83.
            if file.crs.to_epsg() != 32612:
                raise SystemExit(f"{tile} {name} is not in UTM zone 12")
            top, bottom = min(box["north"], file.bounds.top), max(box["south"], file.bounds.bottom)
            rows = int((top - bottom) // FINE)
            values = file.read(
                1,
                window=from_bounds(west, bottom, east, top, file.transform),
                out_shape=(rows, shape[1]),
                resampling=Resampling.nearest if name == "scl" else Resampling.average,
            )
            row = int((box["north"] - top) // FINE)
            out[row : row + rows] = values
        return out

    names = ("green", "swir16", "nir", "scl")
    jobs = [(tile, name) for tile in tiles for name in names]
    with ThreadPoolExecutor(8) as pool:
        read = dict(zip(jobs, pool.map(band, jobs)))
    north_empty = (
        read[("12TVL", "scl")] == 0
    )  # where the northern tile has nothing, use the southern
    green, shortwave, near, classes = (
        np.where(north_empty, read[("12TVK", name)], read[("12TVL", name)]).astype(np.float32)
        for name in names
    )
    index = (green - shortwave) / np.maximum(green + shortwave, 1)
    seen = classes > 0
    snow = seen & (index > SNOW_INDEX) & (near > SNOW_NEAR_INFRARED)
    hidden = ~seen | (np.isin(classes, HIDDEN) & ~snow)
    np.savez_compressed(cache, snow=snow, hidden=hidden)
    return snow, hidden


def scene_label(day: str) -> str:
    return f"{day[:4]}-{day[4:6]}-{day[6:]}"


# --- 4. How deep, roughly ---------------------------------------------------------


def station_depths(days: list[str]) -> list[dict]:
    """Snow depth at each station at the start of each flight day, and when its snow went."""
    triplets = ",".join(f"{number}:UT:SNTL" for number in STATIONS)
    about = json.loads(fetch(f"{SNOTEL}stations?stationTriplets={triplets}"))
    readings = json.loads(
        fetch(
            f"{SNOTEL}data?stationTriplets={triplets}&elements=SNWD&duration=DAILY"
            "&beginDate=2020-04-15&endDate=2020-07-31&periodRef=START"
        )
    )
    by_station = {
        station["stationTriplet"]: {
            value["date"][:10]: value.get("value") for value in station["data"][0]["values"]
        }
        for station in readings
    }
    out = []
    for station in about:
        depth = by_station[station["stationTriplet"]]
        ordered = sorted(depth)
        # The first day with no snow that stays that way for three days.
        gone = next(
            (
                day
                for at, day in enumerate(ordered[:-2])
                if all(depth[later] == 0 for later in ordered[at : at + 3])
            ),
            None,
        )
        out.append(
            {
                "name": station["name"],
                "elevation": round(station["elevation"] * 0.3048),
                "latitude": station["latitude"],
                "longitude": station["longitude"],
                "bareFrom": gone,
                "depthCm": {
                    day: None if depth.get(day) is None else round(depth[day] * 2.54)
                    for day in days
                },
                "laterSnowDays": [day for day in ordered if gone and day > gone and depth[day]],
            }
        )
    return sorted(out, key=lambda station: -station["elevation"])


# --- The picture ------------------------------------------------------------------


def picture(
    path: Path, height: np.ndarray, ours: np.ndarray, period: np.ndarray, snowy: np.ndarray
):
    """Shaded relief of the box, tinted by when the 2020 survey flew it, snow in red."""
    from PIL import Image

    step = 4  # one pixel per 80 m
    filled = np.nan_to_num(finer(height), nan=float(np.nanmin(height)))
    down, across = np.gradient(filled, FINE)
    # Light from the north-west, 45 degrees up.
    shade = (0.5 * across - 0.5 * down + 0.7071) / np.sqrt(across**2 + down**2 + 1)
    gray = np.clip(60 + 190 * shade, 0, 255)[..., None] * np.ones(3)
    tints = {1: (0.55, 0.75, 1.0), 2: (0.6, 0.95, 0.6), 3: (1.0, 0.85, 0.5)}  # blue, green, tan
    for number, tint in tints.items():
        gray[ours & (period == number)] *= tint
    rows, columns = gray.shape[0] // step, gray.shape[1] // step
    image = gray[: rows * step : step, : columns * step : step]
    # A square of the picture is red if any of its 16 squares of ground had snow.
    any_snow = snowy[: rows * step, : columns * step].reshape(rows, step, columns, step).any((1, 3))
    image[any_snow] = (220, 30, 30)
    Image.fromarray(image.astype(np.uint8)).save(path, quality=85)


# --- Main -------------------------------------------------------------------------


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--picture", type=Path, help="also write a map to this file")
    arguments = parser.parse_args()

    sources = json.loads((HERE / "wasatch.json").read_text())
    box = sources["box"]
    rank = next(p["priority"] for p in sources["projects"] if p["project"] == SURVEY)
    DATA.mkdir(exist_ok=True)

    cache = DATA / "heights-40m.npz"
    if cache.exists():
        height, supplier = np.load(cache)["height"], np.load(cache)["supplier"]
    else:
        height, supplier = heights_and_supplier(sources)
        np.savez_compressed(cache, height=height, supplier=supplier)
    high, ours = finer(height), finer(supplier == rank)
    square_km = FINE * FINE / 1e6

    def area(mask: np.ndarray) -> float:
        return round(float(mask.sum()) * square_km, 2)

    flown, swath_count = flown_by_day(box)
    flown = {day: mask & ours for day, mask in flown.items() if (mask & ours).any()}
    times_flown = sum(mask.astype(np.uint8) for mask in flown.values())
    if (ours & (times_flown == 0)).any():
        raise SystemExit("some of the survey's ground is inside no swath")
    print(f"{SURVEY} supplies {area(ours):,.0f} km2, all of it inside a swath")

    scenes = {day: read_scene(day, box) for day in SCENES}
    countable = high > SNOW_FLOOR

    days = []
    most = np.zeros(ours.shape, dtype=bool)  # snow in the scene before the flight
    least = np.zeros(ours.shape, dtype=bool)  # snow in the scene after
    nearest = np.zeros(ours.shape, dtype=bool)  # snow in whichever of the two is closer in time
    for day, mask in flown.items():
        compact = day.replace("-", "")
        before = max(scene for scene in SCENES if scene <= compact)
        after = min((scene for scene in SCENES if scene >= compact), default=None)
        closest = min(
            (scene for scene in (before, after) if scene),
            key=lambda scene: abs(
                datetime.date.fromisoformat(scene_label(scene)) - datetime.date.fromisoformat(day)
            ),
        )
        entry = {
            "day": day,
            "swaths": swath_count[day],
            "squareKm": area(mask),
            "above2500": area(mask & (high > 2500)),
            "above2750": area(mask & (high > 2750)),
            "highest": int(np.nanmax(high[mask])),
        }
        for key, scene, total in (("sceneBefore", before, most), ("sceneAfter", after, least)):
            if scene is None:
                entry[key] = None
                continue
            snow, hidden = scenes[scene]
            under = mask & snow & countable
            total |= under
            if scene == closest:
                nearest |= under
            entry[key] = {
                "day": scene_label(scene),
                "snowSquareKm": area(under),
                "snowAbove2750": area(under & (high > 2750)),
                "hiddenAbove2500": area(mask & hidden & (high > 2500)),
            }
        days.append(entry)
        print(
            f"  {day} {entry['swaths']:3d} swaths {entry['squareKm']:6.1f} km2,"
            f" {entry['above2750']:5.1f} above 2,750 m, snow at most"
            f" {entry['sceneBefore']['snowSquareKm']:.2f} km2"
        )

    # Each square goes to the period of its first flight.
    period = np.zeros(ours.shape, dtype=np.uint8)
    for day, mask in reversed(flown.items()):  # latest first, so the earliest day is written last
        period[mask] = next(
            n for n, (_, start, end) in enumerate(PERIODS, 1) if start <= day <= end
        )
    if (ours & (period == 0)).any():
        raise SystemExit("a flight day falls outside the three periods")

    bands = []
    for low, top in BANDS:
        here = ours & (high > low) & (high <= top)
        if not here.any():
            continue
        bands.append(
            {
                "from": low,
                "to": top,
                "squareKm": area(here),
                "firstFlown": {
                    name: area(here & (period == number))
                    for number, (name, _, _) in enumerate(PERIODS, 1)
                },
                "snowNearestScene": area(here & nearest),
                "snowAtMost": area(here & most),
                "snowAtLeast": area(here & least),
            }
        )

    # Which way the snowy ground faces, in eight directions from north.
    down, across = np.gradient(np.nan_to_num(high, nan=0.0), FINE)
    facing = (np.degrees(np.arctan2(-across, down)) + 22.5) % 360 // 45
    compass = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]
    aspect = {
        name: round(float((facing[nearest] == at).mean()), 2) for at, name in enumerate(compass)
    }

    stretches = []
    for name, south, north in STRETCHES:
        rows = slice((box["north"] - north) // FINE, (box["north"] - south) // FINE)
        days_here = sorted(day for day, mask in flown.items() if (mask[rows] & nearest[rows]).any())
        stretches.append(
            {
                "name": name,
                "south": south,
                "north": north,
                "snowSquareKm": area(nearest[rows]),
                "flown": days_here,
            }
        )

    places = []
    for name, (latitude, longitude) in PLACES.items():
        easting, northing = transform("EPSG:4326", "EPSG:26912", [longitude], [latitude])
        row = int((box["north"] - northing[0]) // FINE)
        column = int((easting[0] - box["west"]) // FINE)
        reach = 750 // FINE
        near = (
            slice(max(row - reach, 0), row + reach),
            slice(max(column - reach, 0), column + reach),
        )
        mine = np.where(ours[near], high[near], -np.inf)
        if not np.isfinite(mine).any():
            raise SystemExit(f"{name} is not on ground the survey supplies")
        top_row, top_column = np.unravel_index(np.argmax(mine), mine.shape)
        places.append(
            {
                "name": name,
                "height": int(mine[top_row, top_column]),
                "flown": [day for day, mask in flown.items() if mask[near][top_row, top_column]],
                "snowNearbySquareKm": area(nearest[near]),
            }
        )

    result = {
        "description": (
            f"When {SURVEY} flew the ground it supplies to the Wasatch box, and how much of"
            " that ground showed snow in the satellite scenes around each flight."
            " Written by pipeline/sources/flight_dates.py. Days are Utah days."
        ),
        "survey": SURVEY,
        "workUnit": WORK_UNIT,
        "swaths": SWATHS_URL + ".shp",
        "suppliesSquareKm": area(ours),
        "flownOnMoreThanOneDaySquareKm": area(ours & (times_flown > 1)),
        "snowRule": {
            "index": SNOW_INDEX,
            "nearInfrared": SNOW_NEAR_INFRARED / 10000,
            "onlyAbove": SNOW_FLOOR,
            "scenes": [scene_label(scene) for scene in SCENES],
        },
        "flownOverSnow": {
            "nearestSceneSquareKm": area(nearest),
            "nearestSceneAbove2750": area(nearest & (high > 2750)),
            "atMostSquareKm": area(most),
            "atLeastSquareKm": area(least),
            "atMostAbove2750": area(most & (high > 2750)),
            "alsoFlownInJuly": area(nearest & (period < 3) & flown_in(flown, "2020-07")),
            "heights": [int(v) for v in np.nanpercentile(high[nearest], [5, 50, 95])],
            "facing": aspect,
        },
        "days": days,
        "bands": bands,
        "stretches": stretches,
        "places": places,
        "stations": station_depths(list(flown)),
    }
    (HERE / "flight-dates-2020.json").write_text(json.dumps(result, indent=2) + "\n")
    # The masks themselves, for snow_sources.py, which looks for older surveys under them.
    np.savez_compressed(
        DATA / "snow-20m.npz", nearest=nearest, most=most, ours=ours, early=period == 1
    )
    print(
        f"flown over snow: {result['flownOverSnow']['nearestSceneSquareKm']} km2 by the nearest"
        f" scene, between {result['flownOverSnow']['atLeastSquareKm']} and"
        f" {result['flownOverSnow']['atMostSquareKm']}"
    )
    if arguments.picture:
        picture(arguments.picture, height, ours, period, nearest)


def flown_in(flown: dict[str, np.ndarray], month: str) -> np.ndarray:
    """The squares flown on any day of a month."""
    masks = [mask for day, mask in flown.items() if day.startswith(month)]
    return np.logical_or.reduce(masks)


if __name__ == "__main__":
    main()
