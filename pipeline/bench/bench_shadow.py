"""Measures the ways ground can shade ground (ADR 015).

Reads the Alta test area's 1 m heights from the pyramid served with the page,
works out where the shadows really fall by walking from every sample toward
the sun a meter at a time, and then measures three ways of getting the same
answer cheaply:

  - a horizon map made beforehand from all the ground: how high the skyline
    stands in a set of directions, at a grid of places;
  - the same map made by the page from what it holds, where everything
    beyond a tile is known only coarsely;
  - a shadow map: the ground as the sun sees it, drawn into a picture of
    depths, at several sizes of texel and details of ground.

    python pipeline/bench/bench_shadow.py

Results go to pipeline/bench/results/shadow.json and shadow.md. It takes
about half an hour on four processors, a third of it brotli at its highest setting.
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import brotli
import numpy as np
from numba import njit, prange

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "pipeline" / "pyramid"))
from codec import decode_tile  # noqa: E402

PYRAMID = ROOT / "client" / "public" / "tiles" / "alta-dev"
RESULTS = Path(__file__).parent / "results"

# The middle of the test area, and the angle from true north to grid north
# there (grid north is west of true north, see docs/architecture/renderer/sun.md).
ALTA = (40.60462, -111.65151)
UTM_12_MERIDIAN = -111.0

MOUNTAIN_STANDARD = timezone(timedelta(hours=-7))
DAY = (2026, 12, 21)
MOMENTS = ["09:00", "10:30", "12:30", "15:30"]

# Horizon maps. The sun is never north of these bearings at this latitude, so
# no direction outside them is stored. 45 directions 5.625 degrees apart is
# the finest set measured, and the coarser sets are every second, fourth and
# eighth of them.
FIRST_BEARING = 56.25
FINEST_STEP = 5.625
FINEST_COUNT = 45
MASTER_SPACING = 2  # meters between the finest horizon samples measured
# A stored horizon is a whole number of these steps. The sun is never higher
# than 73 degrees here, so nothing above 75 needs telling apart.
ANGLE_STEP = 75.0 / 255.0
# How far a walk toward the skyline steps: a meter, or this share of the
# distance walked so far, whichever is longer.
STEP_SHARE = 1.0 / 64.0
# A sample counts as shaded when the ground stands this far above the ray.
CLEARANCE = 0.02

# The most a shadow map's margin grows for light that grazes the ground.
MOST_GRAZING = 20.0

TILE = 512


# ---------------------------------------------------------------------------
# The sun. NOAA's arithmetic, as in client/src/lighting/solar.ts.
# ---------------------------------------------------------------------------


def _orbit(t: float):
    rad = math.radians
    mean_longitude = (280.46646 + t * (36000.76983 + t * 0.0003032)) % 360
    mean_anomaly = rad(357.52911 + t * (35999.05029 - t * 0.0001537))
    eccentricity = 0.016708634 - t * (0.000042037 + t * 0.0000001267)
    center = (
        math.sin(mean_anomaly) * (1.914602 - t * (0.004817 + t * 0.000014))
        + math.sin(2 * mean_anomaly) * (0.019993 - t * 0.000101)
        + math.sin(3 * mean_anomaly) * 0.000289
    )
    wobble = rad(125.04 - 1934.136 * t)
    longitude = rad(mean_longitude + center - 0.00569 - 0.00478 * math.sin(wobble))
    mean_tilt = 23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60
    tilt = rad(mean_tilt + 0.00256 * math.cos(wobble))
    return rad(mean_longitude), mean_anomaly, eccentricity, longitude, tilt


def _refraction(elevation: float) -> float:
    degrees = math.degrees(elevation)
    if degrees > 85:
        return 0.0
    slope = math.tan(elevation)
    if degrees > 5:
        seconds = 58.1 / slope - 0.07 / slope**3 + 0.000086 / slope**5
    elif degrees > -0.575:
        seconds = 1735 + degrees * (-518.2 + degrees * (103.4 + degrees * (-12.79 + degrees * 0.711)))
    else:
        seconds = -20.774 / slope
    return math.radians(seconds / 3600)


def sun_at(moment: datetime, latitude: float, longitude: float) -> tuple[float, float]:
    """The sun's bearing from true north and its height, in degrees."""
    ms = moment.timestamp() * 1000
    t = (ms / 86_400_000 + 2_440_587.5 - 2_451_545) / 36_525
    mean_longitude, mean_anomaly, eccentricity, sun_longitude, tilt = _orbit(t)
    declination = math.asin(math.sin(tilt) * math.sin(sun_longitude))
    y = math.tan(tilt / 2) ** 2
    equation = 4 * math.degrees(
        y * math.sin(2 * mean_longitude)
        - 2 * eccentricity * math.sin(mean_anomaly)
        + 4 * eccentricity * y * math.sin(mean_anomaly) * math.cos(2 * mean_longitude)
        - 0.5 * y * y * math.sin(4 * mean_longitude)
        - 1.25 * eccentricity * eccentricity * math.sin(2 * mean_anomaly)
    )
    utc_minutes = (ms % 86_400_000) / 60_000
    solar_minutes = utc_minutes + equation + 4 * longitude
    hour_angle = math.radians((solar_minutes / 4) % 360 - 180)
    lat = math.radians(latitude)
    sin_elevation = math.sin(lat) * math.sin(declination) + math.cos(lat) * math.cos(
        declination
    ) * math.cos(hour_angle)
    airless = math.asin(max(-1.0, min(1.0, sin_elevation)))
    south = math.atan2(
        math.sin(hour_angle),
        math.cos(hour_angle) * math.sin(lat) - math.tan(declination) * math.cos(lat),
    )
    bearing = (math.degrees(south) + 180) % 360
    return bearing, math.degrees(airless + _refraction(airless))


def grid_convergence(latitude: float, longitude: float) -> float:
    """Degrees from true north to grid north, positive when grid north is east."""
    return math.degrees(
        math.atan(math.tan(math.radians(longitude - UTM_12_MERIDIAN)) * math.sin(math.radians(latitude)))
    )


def grid_sun(moment: datetime) -> tuple[float, float]:
    """The sun over the test area: bearing from the grid's north, and height."""
    bearing, elevation = sun_at(moment, *ALTA)
    return bearing - grid_convergence(*ALTA), elevation


def at(clock: str) -> datetime:
    hour, minute = (int(part) for part in clock.split(":"))
    return datetime(*DAY, hour, minute, tzinfo=MOUNTAIN_STANDARD)


# ---------------------------------------------------------------------------
# The ground
# ---------------------------------------------------------------------------


def load_area() -> np.ndarray:
    """The whole test area at 1 m, rows counting south and columns east."""
    manifest = json.loads((PYRAMID / "manifest.json").read_text())
    finest = next(level for level in manifest["levels"] if level["level"] == 0)
    columns = sorted({column for column, _ in finest["tiles"]})
    rows = sorted({row for _, row in finest["tiles"]})
    heights = np.full((len(rows) * TILE + 1, len(columns) * TILE + 1), np.nan, dtype=np.float32)
    for column, row in finest["tiles"]:
        data = gzip.decompress((PYRAMID / "0" / str(column) / f"{row}.bin").read_bytes())
        top = (row - rows[0]) * TILE
        left = (column - columns[0]) * TILE
        heights[top : top + TILE + 1, left : left + TILE + 1] = decode_tile(data)
    if np.isnan(heights).any():
        raise SystemExit("the test area has holes, which this measurement does not expect")
    return heights


@njit(cache=True, inline="always")
def _height(heights, x, y):
    """The ground at a place between samples, blended from the four around it."""
    column = int(x)
    row = int(y)
    if column >= heights.shape[1] - 1:
        column = heights.shape[1] - 2
    if row >= heights.shape[0] - 1:
        row = heights.shape[0] - 2
    fx = x - column
    fy = y - row
    north = heights[row, column] * (1 - fx) + heights[row, column + 1] * fx
    south = heights[row + 1, column] * (1 - fx) + heights[row + 1, column + 1] * fx
    return north * (1 - fy) + south * fy


# ---------------------------------------------------------------------------
# The slow way: walk from every sample toward the sun, a meter at a time
# ---------------------------------------------------------------------------


@njit(parallel=True, cache=True)
def walked_shadow(heights, bearing, elevation, every):
    """How far away the ground that shades each sample is, or 0 where the sun reaches.

    `every` takes each `every`-th sample of both axes as a place to stand.
    The walk itself is always on the 1 m heights.
    """
    rows = (heights.shape[0] - 1) // every + 1
    columns = (heights.shape[1] - 1) // every + 1
    east = math.sin(math.radians(bearing))
    south = -math.cos(math.radians(bearing))
    rise = math.tan(math.radians(elevation))
    highest = heights.max()
    far_x = heights.shape[1] - 1
    far_y = heights.shape[0] - 1
    blocker = np.zeros((rows, columns), dtype=np.float32)
    for r in prange(rows):
        for c in range(columns):
            x0 = c * every
            y0 = r * every
            h0 = heights[y0, x0]
            t = 1.0
            while True:
                ray = h0 + t * rise
                if ray > highest:
                    break
                x = x0 + t * east
                y = y0 + t * south
                if x < 0 or y < 0 or x > far_x or y > far_y:
                    break
                if _height(heights, x, y) > ray + CLEARANCE:
                    blocker[r, c] = t
                    break
                t += 1.0
    return blocker


# ---------------------------------------------------------------------------
# Horizon maps
# ---------------------------------------------------------------------------


@njit(parallel=True, cache=True)
def bake_horizons(heights, coarse, coarse_every, spacing, bearings, own_tile_only):
    """The skyline's height in degrees, for each direction and each place.

    With `own_tile_only`, ground outside the 512 m tile a place stands in is
    read from `coarse`, every `coarse_every`-th sample: what a page holds of
    ground it is not drawing.
    """
    rows = (heights.shape[0] - 1) // spacing + 1
    columns = (heights.shape[1] - 1) // spacing + 1
    highest = heights.max()
    far_x = heights.shape[1] - 1
    far_y = heights.shape[0] - 1
    horizons = np.zeros((bearings.shape[0], rows, columns), dtype=np.float32)
    for r in prange(rows):
        for c in range(columns):
            x0 = c * spacing
            y0 = r * spacing
            h0 = heights[y0, x0]
            tile_x = min(x0 // TILE, far_x // TILE - 1) * TILE
            tile_y = min(y0 // TILE, far_y // TILE - 1) * TILE
            for d in range(bearings.shape[0]):
                east = math.sin(math.radians(bearings[d]))
                south = -math.cos(math.radians(bearings[d]))
                best = 0.0
                t = 1.0
                while True:
                    if (highest - h0) / t <= best:
                        break
                    x = x0 + t * east
                    y = y0 + t * south
                    if x < 0 or y < 0 or x > far_x or y > far_y:
                        break
                    inside = (
                        x >= tile_x and x <= tile_x + TILE and y >= tile_y and y <= tile_y + TILE
                    )
                    if own_tile_only and not inside:
                        ground = _height(coarse, x / coarse_every, y / coarse_every)
                    else:
                        ground = _height(heights, x, y)
                    slope = (ground - h0) / t
                    if slope > best:
                        best = slope
                    t += max(1.0, t * STEP_SHARE)
                horizons[d, r, c] = math.degrees(math.atan(best))
    return horizons


def stored(horizons: np.ndarray) -> np.ndarray:
    """Horizons as the whole numbers a file would hold, one byte each."""
    return np.clip(np.rint(horizons / ANGLE_STEP), 0, 255).astype(np.uint8)


@njit(parallel=True, cache=True)
def shade_from_horizons(horizons, spacing, first_bearing, bearing_step, bearing, elevation, every, shape):
    """Which samples the horizon map says are shaded: 1 for shade.

    `horizons` holds stored steps. It is read as a shader would read it:
    blended between the four places around the sample and between the two
    directions either side of the sun.
    """
    rows = (shape[0] - 1) // every + 1
    columns = (shape[1] - 1) // every + 1
    place = (bearing - first_bearing) / bearing_step
    d0 = int(math.floor(place))
    if d0 < 0:
        d0 = 0
    if d0 > horizons.shape[0] - 2:
        d0 = horizons.shape[0] - 2
    fd = min(1.0, max(0.0, place - d0))
    last_r = horizons.shape[1] - 1
    last_c = horizons.shape[2] - 1
    shade = np.zeros((rows, columns), dtype=np.uint8)
    for r in prange(rows):
        y = r * every / spacing
        r0 = min(int(y), last_r - 1)
        fy = y - r0
        for c in range(columns):
            x = c * every / spacing
            c0 = min(int(x), last_c - 1)
            fx = x - c0
            total = 0.0
            for k in range(2):
                layer = horizons[d0 + k]
                north = layer[r0, c0] * (1 - fx) + layer[r0, c0 + 1] * fx
                south = layer[r0 + 1, c0] * (1 - fx) + layer[r0 + 1, c0 + 1] * fx
                total += (north * (1 - fy) + south * fy) * (fd if k == 1 else 1 - fd)
            if total * ANGLE_STEP > elevation:
                shade[r, c] = 1
    return shade


# ---------------------------------------------------------------------------
# Shadow maps
# ---------------------------------------------------------------------------


@njit(parallel=True, cache=True)
def shade_from_shadow_map(ground, bearing, elevation, texel, bias):
    """Which samples a shadow map of the given texel size says are shaded.

    The ground is drawn as the sun sees it, with no perspective, into a
    picture that keeps the depth nearest the sun in each texel. A sample is
    shaded when the picture holds something nearer the sun than the sample by
    more than a margin. The margin grows with how steeply the sun's light
    grazes the ground there, as a renderer's slope-scaled bias does: `bias`
    texels for ground at 45 degrees to the light. Ground that faces away from
    the sun is shaded without looking, as a shader knows from the normal.
    The ground is drawn from points half a meter apart so that no texel is
    missed.
    """
    b = math.radians(bearing)
    e = math.radians(elevation)
    # Toward the sun, across it, and up as the sun sees it. X east, Y north.
    lx, ly, lz = math.sin(b) * math.cos(e), math.cos(b) * math.cos(e), math.sin(e)
    ux, uy = math.cos(b), -math.sin(b)
    vx, vy, vz = -math.sin(b) * math.sin(e), -math.cos(b) * math.sin(e), math.cos(e)
    rows, columns = ground.shape
    lowest, highest = ground.min(), ground.max()
    u_min = v_min = 1e30
    u_max = v_max = -1e30
    for x in (0.0, columns - 1.0):
        for y in (0.0, 1.0 - rows):
            for z in (lowest, highest):
                u = x * ux + y * uy
                v = x * vx + y * vy + z * vz
                u_min, u_max = min(u_min, u), max(u_max, u)
                v_min, v_max = min(v_min, v), max(v_max, v)
    width = int((u_max - u_min) / texel) + 2
    height = int((v_max - v_min) / texel) + 2
    depths = np.full((height, width), -1e30, dtype=np.float32)
    # Drawing is not done in parallel: two points can land in one texel.
    for r2 in range(2 * rows - 1):
        for c2 in range(2 * columns - 1):
            z = _height(ground, c2 * 0.5, r2 * 0.5)
            x = c2 * 0.5
            y = -r2 * 0.5
            i = int((x * ux + y * uy - u_min) / texel)
            j = int((x * vx + y * vy + z * vz - v_min) / texel)
            depth = x * lx + y * ly + z * lz
            if depth > depths[j, i]:
                depths[j, i] = depth
    shade = np.zeros((rows, columns), dtype=np.uint8)
    for r in prange(rows):
        for c in range(columns):
            z = ground[r, c]
            x = float(c)
            y = -float(r)
            # The slope here, from the samples either side, and from it how
            # squarely the ground faces the sun.
            west = ground[r, max(c - 1, 0)]
            east = ground[r, min(c + 1, columns - 1)]
            north = ground[max(r - 1, 0), c]
            south = ground[min(r + 1, rows - 1), c]
            nx = (west - east) * 0.5
            ny = (south - north) * 0.5
            facing = (nx * lx + ny * ly + lz) / math.sqrt(nx * nx + ny * ny + 1.0)
            if facing <= 0:
                shade[r, c] = 1
                continue
            grazing = min(math.sqrt(1.0 - facing * facing) / facing, MOST_GRAZING)
            i = int((x * ux + y * uy - u_min) / texel)
            j = int((x * vx + y * vy + z * vz - v_min) / texel)
            if depths[j, i] > x * lx + y * ly + z * lz + bias * texel * (grazing + 0.25):
                shade[r, c] = 1
    return shade, width, height


@njit(parallel=True, cache=True)
def redrawn(heights, every):
    """The ground as a mesh of every `every`-th sample draws it, back on the 1 m grid."""
    coarse = heights[::every, ::every].copy()
    out = np.empty_like(heights)
    for r in prange(heights.shape[0]):
        for c in range(heights.shape[1]):
            out[r, c] = _height(coarse, c / every, r / every)
    return out


# ---------------------------------------------------------------------------
# Comparing with the slow way
# ---------------------------------------------------------------------------


def compare(shade: np.ndarray, truth: np.ndarray, meters: float = 1.0) -> dict:
    """How much ground is lit wrong, and how far the shadow's edge is out on average."""
    wrong = float((shade != truth).mean())
    crossings = int((truth[:, 1:] != truth[:, :-1]).sum() + (truth[1:, :] != truth[:-1, :]).sum())
    # Counting crossings between neighbours overstates a slanted edge's
    # length by 4/pi on average over all slants.
    edge = crossings * meters * math.pi / 4
    area = float((shade != truth).sum()) * meters * meters
    return {"wrongPercent": round(100 * wrong, 3), "edgeOffMeters": round(area / edge, 2) if edge else 0.0}


def pack(planes: np.ndarray) -> bytes:
    """A tile's horizons packed as a terrain tile is: predicted from three neighbours, sign folded."""
    values = planes.astype(np.int16)
    residual = np.diff(np.diff(values, axis=2, prepend=0), axis=1, prepend=0)
    folded = ((residual << 1) ^ (residual >> 15)) & 0xFF
    return folded.astype(np.uint8).tobytes()


def tile_sizes(master: np.ndarray, subset: int, per_tile: int) -> list[dict]:
    """Bytes of a horizon file for each whole tile of the area, by level."""
    rows = []
    for level in range(4):
        tile_meters = TILE << level
        step = tile_meters // (per_tile - 1) // MASTER_SPACING
        if step < 1:
            continue
        count = (master.shape[1] - 1) * MASTER_SPACING // tile_meters
        if count < 1:
            continue
        raw = packed = plain = tiles = 0
        for ty in range(count):
            for tx in range(count):
                top = ty * tile_meters // MASTER_SPACING
                left = tx * tile_meters // MASTER_SPACING
                size = tile_meters // MASTER_SPACING
                planes = master[::subset, top : top + size + 1 : step, left : left + size + 1 : step]
                raw += planes.size
                plain += len(brotli.compress(planes.tobytes(), quality=11))
                packed += len(brotli.compress(pack(planes), quality=11))
                tiles += 1
        rows.append(
            {
                "level": level,
                "tiles": tiles,
                "samplesASide": per_tile,
                "directions": int(master[::subset].shape[0]),
                "rawBytes": raw // tiles,
                "brotliBytes": plain // tiles,
                "packedBrotliBytes": packed // tiles,
            }
        )
    return rows


def daylight(step_minutes: int) -> list[datetime]:
    start = datetime(*DAY, 0, 0, tzinfo=MOUNTAIN_STANDARD)
    moments = [start + timedelta(minutes=m) for m in range(step_minutes // 2, 1440, step_minutes)]
    return [m for m in moments if grid_sun(m)[1] > 0]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--quick", action="store_true", help="a quarter of the area, to try the script")
    args = parser.parse_args()

    heights = load_area()
    if args.quick:
        heights = np.ascontiguousarray(heights[: 2 * TILE + 1, 4 * TILE : 6 * TILE + 1])
    shape = heights.shape
    result: dict = {
        "area": {
            "samples": [int(shape[1]), int(shape[0])],
            "lowest": round(float(heights.min()), 1),
            "highest": round(float(heights.max()), 1),
        },
        "day": "%04d-%02d-%02d" % DAY,
    }

    # The slow way, for each moment.
    truths = {}
    result["moments"] = []
    for clock in MOMENTS:
        bearing, elevation = grid_sun(at(clock))
        started = time.perf_counter()
        blocker = walked_shadow(heights, bearing, elevation, 1)
        seconds = time.perf_counter() - started
        shaded = blocker > 0
        truths[clock] = shaded.astype(np.uint8)
        far = blocker[shaded]
        result["moments"].append(
            {
                "clock": clock,
                "gridBearing": round(bearing, 2),
                "elevation": round(elevation, 2),
                "shadedPercent": round(100 * float(shaded.mean()), 1),
                "walkSeconds": round(seconds, 1),
                "shadedFromBeyond": {
                    str(d): round(100 * float((far > d).mean()), 1) for d in (64, 512, 1024, 2048)
                },
                "farthestBlocker": round(float(far.max()), 0) if far.size else 0,
            }
        )
        print(result["moments"][-1], flush=True)

    # Horizon maps made from all the ground.
    bearings = FIRST_BEARING + FINEST_STEP * np.arange(FINEST_COUNT)
    started = time.perf_counter()
    master_float = bake_horizons(heights, heights, 1, MASTER_SPACING, bearings, False)
    bake_seconds = time.perf_counter() - started
    master = stored(master_float)
    places = master.shape[1] * master.shape[2]
    result["horizonBake"] = {
        "spacing": MASTER_SPACING,
        "directions": FINEST_COUNT,
        "places": places,
        "seconds": round(bake_seconds, 1),
        "microsecondsAPlaceAndDirection": round(1e6 * bake_seconds / places / FINEST_COUNT, 3),
        "highestHorizon": round(float(master_float.max()), 1),
    }
    print(result["horizonBake"], flush=True)

    result["horizonMaps"] = []
    for subset in (1, 2, 4, 8):
        for step in (1, 2, 4, 8, 16):
            maps = np.ascontiguousarray(master[::subset, ::step, ::step])
            row = {
                "directions": int(maps.shape[0]),
                "degreesApart": FINEST_STEP * subset,
                "spacing": MASTER_SPACING * step,
                "moments": {},
            }
            for clock in MOMENTS:
                bearing, elevation = grid_sun(at(clock))
                shade = shade_from_horizons(
                    maps, MASTER_SPACING * step, FIRST_BEARING, FINEST_STEP * subset,
                    bearing, elevation, 1, shape,
                )
                row["moments"][clock] = compare(shade, truths[clock])
            result["horizonMaps"].append(row)
            print(row, flush=True)

    # What storing a horizon in one byte costs: the finest map, not rounded.
    result["unrounded"] = {}
    for clock in MOMENTS:
        bearing, elevation = grid_sun(at(clock))
        shade = shade_from_horizons(
            master_float / np.float32(ANGLE_STEP), MASTER_SPACING, FIRST_BEARING, FINEST_STEP,
            bearing, elevation, 1, shape,
        )
        result["unrounded"][clock] = compare(shade, truths[clock])
    del master_float

    # The same map made by the page: its own tile at 4 m, everything else coarser.
    result["madeByThePage"] = []
    for own_every, coarse_every in ((4, 16), (4, 32)):
        own = redrawn(heights, own_every)
        coarse = np.ascontiguousarray(heights[::coarse_every, ::coarse_every])
        picked = FIRST_BEARING + FINEST_STEP * 4 * np.arange(12)
        started = time.perf_counter()
        maps = stored(bake_horizons(own, coarse, coarse_every, 4 * own_every, picked, True))
        seconds = time.perf_counter() - started
        row = {
            "ownSpacing": own_every,
            "beyondSpacing": coarse_every,
            "horizonSpacing": 4 * own_every,
            "directions": 12,
            "secondsATile": round(seconds / (maps.shape[1] * maps.shape[2]) * 129 * 129, 3),
            "moments": {},
        }
        for clock in MOMENTS:
            bearing, elevation = grid_sun(at(clock))
            shade = shade_from_horizons(
                maps, 4 * own_every, FIRST_BEARING, FINEST_STEP * 4, bearing, elevation, 1, shape
            )
            row["moments"][clock] = compare(shade, truths[clock])
        result["madeByThePage"].append(row)
        print(row, flush=True)

    # Shadow maps.
    result["shadowMaps"] = []
    for ground_every in (1, 8):
        ground = heights if ground_every == 1 else redrawn(heights, ground_every)
        for texel in (1.125, 2.25, 4.5, 9.0):
            row = {"groundSpacing": ground_every, "texel": texel, "moments": {}}
            for clock in MOMENTS:
                bearing, elevation = grid_sun(at(clock))
                best = None
                for bias in (1.0, 2.0, 3.0):
                    shade, width, height = shade_from_shadow_map(
                        ground, bearing, elevation, texel, bias
                    )
                    score = compare(shade, truths[clock])
                    if best is None or score["wrongPercent"] < best["wrongPercent"]:
                        best = {**score, "bias": bias, "picture": [width, height]}
                row["moments"][clock] = best
            result["shadowMaps"].append(row)
            print(row, flush=True)

    # Sizes of a horizon file.
    result["sizes"] = []
    for subset, per_tile in ((4, 129), (2, 129), (2, 65)):
        result["sizes"].extend(tile_sizes(master, subset, per_tile))
    print(result["sizes"], flush=True)

    # Hours of sun over the day, at places 8 m apart, counted every 5 minutes.
    every = 8
    step_minutes = 5
    moments = daylight(step_minutes)
    grid = ((shape[0] - 1) // every + 1, (shape[1] - 1) // every + 1)
    walked = np.zeros(grid, dtype=np.float32)
    looked = {
        (4, 2): np.zeros(grid, dtype=np.float32),
        (4, 4): np.zeros(grid, dtype=np.float32),
        (4, 8): np.zeros(grid, dtype=np.float32),
        (2, 4): np.zeros(grid, dtype=np.float32),
        (2, 8): np.zeros(grid, dtype=np.float32),
        (2, 16): np.zeros(grid, dtype=np.float32),
    }
    walk_seconds = look_seconds = 0.0
    for moment in moments:
        bearing, elevation = grid_sun(moment)
        started = time.perf_counter()
        walked += walked_shadow(heights, bearing, elevation, every) == 0
        walk_seconds += time.perf_counter() - started
        for (subset, step), total in looked.items():
            maps = np.ascontiguousarray(master[::subset, ::step, ::step])
            started = time.perf_counter()
            total += shade_from_horizons(
                maps, MASTER_SPACING * step, FIRST_BEARING, FINEST_STEP * subset,
                bearing, elevation, every, shape,
            ) == 0
            if (subset, step) == (2, 8):
                look_seconds += time.perf_counter() - started
    hours = walked * step_minutes / 60
    cell = 496 // every
    blocks = hours[: (grid[0] // cell) * cell, : (grid[1] // cell) * cell]
    blocks = blocks.reshape(grid[0] // cell, cell, grid[1] // cell, cell).transpose(0, 2, 1, 3)
    blocks = blocks.reshape(blocks.shape[0], blocks.shape[1], -1)
    middles = blocks[:, :, (cell // 2) * cell + cell // 2]
    result["hoursOfSun"] = {
        "placesApart": every,
        "minutesApart": step_minutes,
        "momentsOfDaylight": len(moments),
        "meanHours": round(float(hours.mean()), 2),
        "placesWithNoSun": round(100 * float((hours == 0).mean()), 1),
        "walkSeconds": round(walk_seconds, 1),
        "lookSeconds": round(look_seconds, 2),
        "fromHorizons": [
            {
                "directions": int(master[::subset].shape[0]),
                "spacing": MASTER_SPACING * step,
                "meanMinutesOff": round(float(np.abs(total * step_minutes - walked * step_minutes).mean()), 1),
                "ninetyFifthMinutesOff": round(
                    float(np.percentile(np.abs(total * step_minutes - walked * step_minutes), 95)), 1
                ),
            }
            for (subset, step), total in looked.items()
        ],
        "in500mCells": {
            "cells": int(blocks.shape[0] * blocks.shape[1]),
            "meanSpreadHours": round(float(blocks.std(axis=2).mean()), 2),
            "meanRangeHours": round(float((blocks.max(axis=2) - blocks.min(axis=2)).mean()), 2),
            "middleAgainstMeanHours": round(float(np.abs(middles - blocks.mean(axis=2)).mean()), 2),
        },
    }
    print(result["hoursOfSun"], flush=True)

    if args.quick:
        return 0
    RESULTS.mkdir(exist_ok=True)
    (RESULTS / "shadow.json").write_text(json.dumps(result, indent=2) + "\n")
    (RESULTS / "shadow.md").write_text(write_markdown(result))
    return 0


def write_markdown(result: dict) -> str:
    clocks = [m["clock"] for m in result["moments"]]
    out = [
        "# Shadow measurements",
        "",
        "Written by `pipeline/bench/bench_shadow.py`. Do not edit by hand. What the numbers mean is in"
        " [the benchmark page](../../../docs/benchmarks/shadow-technique.md).",
        "",
        f"The Alta test area, {result['area']['samples'][0]:,} by {result['area']['samples'][1]:,} samples"
        f" 1 m apart, {result['area']['lowest']} m to {result['area']['highest']} m, on {result['day']},"
        " mountain standard time.",
        "",
        "## The slow way",
        "",
        "| Time | Sun's bearing on the grid | Sun's height | Ground in shade | Seconds |"
        " Shaded from over 64 m | over 512 m | over 1,024 m | over 2,048 m | Farthest, m |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for m in result["moments"]:
        b = m["shadedFromBeyond"]
        out.append(
            f"| {m['clock']} | {m['gridBearing']} | {m['elevation']} | {m['shadedPercent']}% |"
            f" {m['walkSeconds']} | {b['64']}% | {b['512']}% | {b['1024']}% | {b['2048']}% |"
            f" {m['farthestBlocker']:,.0f} |"
        )
    bake = result["horizonBake"]
    out += [
        "",
        "## Horizon maps made from all the ground",
        "",
        f"Making {bake['directions']} directions at {bake['places']:,} places {bake['spacing']} m apart took"
        f" {bake['seconds']} s: {bake['microsecondsAPlaceAndDirection']} microseconds for one direction at"
        f" one place. The highest horizon is {bake['highestHorizon']} degrees.",
        "",
        "Each cell is the share of ground lit wrong, and in brackets how far the shadow's edge is out on"
        " average, in meters.",
        "",
        "| Directions | Degrees apart | Meters between places | " + " | ".join(clocks) + " |",
        "| ---: | ---: | ---: | " + " | ".join("---:" for _ in clocks) + " |",
    ]

    def cell(score: dict) -> str:
        return f"{score['wrongPercent']}% ({score['edgeOffMeters']})"

    for row in result["horizonMaps"]:
        out.append(
            f"| {row['directions']} | {row['degreesApart']} | {row['spacing']} | "
            + " | ".join(cell(row["moments"][c]) for c in clocks)
            + " |"
        )
    out += [
        "",
        "The finest map with its horizons not rounded to a byte: "
        + ", ".join(f"{c} {cell(result['unrounded'][c])}" for c in clocks)
        + ".",
        "",
        "## Horizon maps made by the page",
        "",
        "Twelve directions. A tile knows its own ground at the first spacing and all other ground at the"
        " second.",
        "",
        "| Own ground, m | Other ground, m | Meters between places | Seconds a tile | "
        + " | ".join(clocks)
        + " |",
        "| ---: | ---: | ---: | ---: | " + " | ".join("---:" for _ in clocks) + " |",
    ]
    for row in result["madeByThePage"]:
        out.append(
            f"| {row['ownSpacing']} | {row['beyondSpacing']} | {row['horizonSpacing']} | {row['secondsATile']} | "
            + " | ".join(cell(row["moments"][c]) for c in clocks)
            + " |"
        )
    out += [
        "",
        "## Shadow maps",
        "",
        "The best of three margins for each cell.",
        "",
        "| Ground drawn every, m | Texel, m | Picture at 09:00 | " + " | ".join(clocks) + " |",
        "| ---: | ---: | ---: | " + " | ".join("---:" for _ in clocks) + " |",
    ]
    for row in result["shadowMaps"]:
        picture = row["moments"][clocks[0]]["picture"]
        out.append(
            f"| {row['groundSpacing']} | {row['texel']} | {picture[0]:,} x {picture[1]:,} | "
            + " | ".join(cell(row["moments"][c]) for c in clocks)
            + " |"
        )
    out += [
        "",
        "## A tile's horizon file",
        "",
        "Bytes, averaged over the whole tiles of the test area at each level.",
        "",
        "| Level | Tiles | Samples a side | Directions | Raw | brotli | Tile packing, brotli |",
        "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for row in result["sizes"]:
        out.append(
            f"| {row['level']} | {row['tiles']} | {row['samplesASide']} | {row['directions']} |"
            f" {row['rawBytes']:,} | {row['brotliBytes']:,} | {row['packedBrotliBytes']:,} |"
        )
    sun = result["hoursOfSun"]
    cells = sun["in500mCells"]
    out += [
        "",
        "## Hours of sun",
        "",
        f"Places {sun['placesApart']} m apart, the sun looked for every {sun['minutesApart']} minutes,"
        f" {sun['momentsOfDaylight']} times in the day. The slow way took {sun['walkSeconds']} s and gives"
        f" {sun['meanHours']} hours on average, with {sun['placesWithNoSun']}% of places getting none."
        f" Looking the same day up in a map of 23 directions at 16 m took {sun['lookSeconds']} s.",
        "",
        "| Directions | Meters between places | Mean minutes off | 95th percentile |",
        "| ---: | ---: | ---: | ---: |",
    ]
    for row in sun["fromHorizons"]:
        out.append(
            f"| {row['directions']} | {row['spacing']} | {row['meanMinutesOff']} | {row['ninetyFifthMinutesOff']} |"
        )
    out += [
        "",
        f"Inside the {cells['cells']} cells of 496 m that fit in the area, the hours differ from place to"
        f" place by {cells['meanSpreadHours']} hours (standard deviation) and by {cells['meanRangeHours']}"
        f" hours from the least to the most. The place at a cell's middle is {cells['middleAgainstMeanHours']}"
        " hours from the cell's mean, on average.",
        "",
    ]
    return "\n".join(out)


if __name__ == "__main__":
    sys.exit(main())
