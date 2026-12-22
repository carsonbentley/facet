"""Measures where a wind snapshot should come from and how big it is (ADR 029).

For each hour of real days it reads the HRRR model's analysis from NOAA's
public archive, puts the wind 10 m and 80 m above the ground and the gust
on the conditions grid of ADR 028, and measures two things:

- how big an hour of wind is under each way of writing it down, and
- how far the model is from what the stations in the box read that hour.

    python pipeline/bench/bench_wind.py 2026-12-19 2026-12-20 2026-12-21

Only the five fields it needs are fetched from each 150 MB file, by the
byte ranges in the file's index: about 9 MB an hour. The stations are the
ones the weather archive pulls (pipeline/weather/stations.json), asked of
the National Weather Service API, which keeps about seven days. So the
days must be within the last week. Everything fetched is kept in --cache
and a second run reads it from there.

Results go to pipeline/bench/results/wind.json and wind.md.
"""

from __future__ import annotations

import argparse
import http.client
import json
import math
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

import brotli
import eccodes
import numpy as np
from pyproj import CRS, Transformer

HERE = Path(__file__).resolve().parent
RESULTS = HERE / "results"
STATIONS = HERE.parent / "weather" / "stations.json"

# The Wasatch box in UTM 12N and the snapshot grid of ADR 028.
BOX_WEST, BOX_EAST = 418_000, 466_000
BOX_SOUTH, BOX_NORTH = 4_465_000, 4_588_000
SPACING = 500
NO_VALUE = 0xFFFF

HRRR = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{day}/conus/hrrr.t{hour:02d}z.wrfsfcf00.grib2"
NWS = "https://api.weather.gov/stations/{id}/observations?start={start}&end={end}"
USER_AGENT = "facet-bench"

# The lines of a file's index that are wanted, and what each is called here.
FIELDS = {
    "GUST:surface": "gust",
    "UGRD:10 m above ground": "u10",
    "VGRD:10 m above ground": "v10",
    "UGRD:80 m above ground": "u80",
    "VGRD:80 m above ground": "v80",
}

# A stored unit of speed is a tenth of a metre a second. A component can be
# negative, so it is stored with this much added.
STEP = 0.1
ZERO = 30_000

# A station counts as high at or above this, in metres: the ridge tops.
HIGH = 3_000
# A reading is compared with an hour if it was taken this close to it.
NEAR = timedelta(minutes=20)


def get(url: str, headers: dict | None = None, tries: int = 4) -> bytes:
    """The body at an address. Asks again after a failure, a little later each time."""
    for attempt in range(tries):
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, **(headers or {})})
        try:
            with urllib.request.urlopen(request, timeout=60) as answer:
                return answer.read()
        except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException):
            if attempt == tries - 1:
                raise
            time.sleep(2 * (attempt + 1))
    raise AssertionError("unreachable")


def cached(path: Path, make) -> bytes:
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(make())
    return path.read_bytes()


# ---------------------------------------------------------------- the model


def ranges(index: str) -> dict[str, tuple[int, int]]:
    """Where each wanted field lies in the file: name to (first byte, last byte)."""
    lines = [line.split(":") for line in index.strip().splitlines()]
    found = {}
    for here, after in zip(lines, lines[1:] + [None]):
        name = FIELDS.get(f"{here[3]}:{here[4]}")
        # The 10 m wind is in the file twice: now, and the hour's strongest.
        if name and here[5] == "anl":
            found[name] = (int(here[1]), int(after[1]) - 1 if after else -1)
    missing = set(FIELDS.values()) - set(found)
    if missing:
        raise ValueError(f"the index has no {sorted(missing)}")
    return found


def fetch_hour(cache: Path, when: datetime) -> dict:
    """The wanted fields of one hour's analysis: their bytes, and what was learned on the way."""
    url = HRRR.format(day=when.strftime("%Y%m%d"), hour=when.hour)
    folder = cache / "hrrr" / when.strftime("%Y%m%d")
    index = cached(folder / f"{when.hour:02d}.idx", lambda: get(url + ".idx")).decode()
    out = {"messages": {}, "bytes": 0}
    for name, (first, last) in ranges(index).items():
        span = f"bytes={first}-{last if last >= 0 else ''}"
        data = cached(folder / f"{when.hour:02d}.{name}.grib2", lambda: get(url, {"Range": span}))
        out["messages"][name] = data
        out["bytes"] += len(data)
    return out


def decode(message: bytes) -> tuple[np.ndarray, dict]:
    """One GRIB message as rows by columns, south row first, with what says where its grid is."""
    handle = eccodes.codes_new_from_message(message)
    try:
        keys = {
            key: eccodes.codes_get(handle, key)
            for key in (
                "Nx",
                "Ny",
                "DxInMetres",
                "DyInMetres",
                "latitudeOfFirstGridPointInDegrees",
                "longitudeOfFirstGridPointInDegrees",
                "LaDInDegrees",
                "LoVInDegrees",
                "Latin1InDegrees",
                "Latin2InDegrees",
                "jScansPositively",
                "uvRelativeToGrid",
                "gridType",
            )
        }
        values = eccodes.codes_get_values(handle).reshape(keys["Ny"], keys["Nx"])
    finally:
        eccodes.codes_release(handle)
    if keys["gridType"] != "lambert" or not keys["jScansPositively"]:
        raise ValueError("not the grid this script knows")
    return values, keys


class ModelGrid:
    """Where the conditions grid's samples lie in the model's grid, worked out once."""

    def __init__(self, keys: dict):
        # The model's own map: a cone touching a round Earth at 38.5 north.
        lcc = CRS.from_proj4(
            f"+proj=lcc +lat_1={keys['Latin1InDegrees']} +lat_2={keys['Latin2InDegrees']} "
            f"+lat_0={keys['LaDInDegrees']} +lon_0={keys['LoVInDegrees']} +R=6371229 +units=m +no_defs"
        )
        self.keys = keys
        self.from_lonlat = Transformer.from_crs("EPSG:4326", lcc, always_xy=True)
        self.from_utm = Transformer.from_crs("EPSG:26912", lcc, always_xy=True)
        self.x0, self.y0 = self.from_lonlat.transform(
            keys["longitudeOfFirstGridPointInDegrees"], keys["latitudeOfFirstGridPointInDegrees"]
        )
        east = np.arange(BOX_WEST, BOX_EAST + 1, SPACING, dtype=np.float64)
        north = np.arange(BOX_NORTH, BOX_SOUTH - 1, -SPACING, dtype=np.float64)
        self.east, self.north = np.meshgrid(east, north)
        self.row, self.column = self.position(self.east, self.north)
        # The terrain grid's north, as a direction on the model's map. Both maps
        # keep angles true, so east is that turned a quarter.
        x1, y1 = self.from_utm.transform(self.east, self.north)
        x2, y2 = self.from_utm.transform(self.east, self.north + 1000)
        length = np.hypot(x2 - x1, y2 - y1)
        self.north_x, self.north_y = (x2 - x1) / length, (y2 - y1) / length

    def position(self, easting, northing):
        """Fractional (row, column) in the model's grid of places on the terrain's grid."""
        x, y = self.from_utm.transform(easting, northing)
        return (y - self.y0) / self.keys["DyInMetres"], (x - self.x0) / self.keys["DxInMetres"]

    def position_lonlat(self, lon, lat):
        x, y = self.from_lonlat.transform(lon, lat)
        return (y - self.y0) / self.keys["DyInMetres"], (x - self.x0) / self.keys["DxInMetres"]

    def cells_in_box(self) -> int:
        """How many of the model's cells have their centre in the box."""
        to_utm = Transformer.from_crs(self.from_utm.target_crs, "EPSG:26912", always_xy=True)
        columns = np.arange(int(self.column.min()) - 2, int(self.column.max()) + 3)
        rows = np.arange(int(self.row.min()) - 2, int(self.row.max()) + 3)
        c, r = np.meshgrid(columns, rows)
        e, n = to_utm.transform(self.x0 + c * self.keys["DxInMetres"], self.y0 + r * self.keys["DyInMetres"])
        return int(((e >= BOX_WEST) & (e <= BOX_EAST) & (n >= BOX_SOUTH) & (n <= BOX_NORTH)).sum())

    def turn(self, u: np.ndarray, v: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Wind along the model's grid as wind along the terrain's grid: (to the east, to the north)."""
        return u * self.north_y - v * self.north_x, u * self.north_x + v * self.north_y


def blend(grid: np.ndarray, row, column) -> np.ndarray:
    """A field read between the four cell centres around each place."""
    r0, c0 = np.floor(row).astype(int), np.floor(column).astype(int)
    fr, fc = row - r0, column - c0
    return (
        grid[r0, c0] * (1 - fr) * (1 - fc)
        + grid[r0, c0 + 1] * (1 - fr) * fc
        + grid[r0 + 1, c0] * fr * (1 - fc)
        + grid[r0 + 1, c0 + 1] * fr * fc
    )


# ------------------------------------------------------- writing it down


def tile_packing(stored: np.ndarray) -> bytes:
    """The packing of a terrain tile and of a snow snapshot (ADR 010, ADR 028), without the header."""
    residual = np.diff(np.diff(stored.astype(np.int64), axis=1, prepend=0), axis=0, prepend=0)
    signed = (residual & 0xFFFF).astype(np.uint16).astype(np.int16).astype(np.int64)
    folded = ((signed << 1) ^ (signed >> 15)) & 0xFFFF
    return (folded & 0xFF).astype(np.uint8).tobytes() + (folded >> 8).astype(np.uint8).tobytes()


def packed(*grids: np.ndarray) -> int:
    """Bytes of one file that holds these grids one after another, through brotli."""
    return len(brotli.compress(b"".join(tile_packing(g) for g in grids), quality=11))


def speed_units(values: np.ndarray) -> np.ndarray:
    return np.rint(values / STEP).astype(np.int64)


def from_direction(east: np.ndarray, north: np.ndarray) -> np.ndarray:
    """The direction the wind comes from, in whole degrees clockwise from grid north, 0 to 359."""
    return np.rint(np.degrees(np.arctan2(-east, -north))).astype(np.int64) % 360


def sizes(east: np.ndarray, north: np.ndarray, gust: np.ndarray) -> dict[str, int]:
    """An hour of wind under each way of writing it down, in bytes."""
    e, n, g = speed_units(east) + ZERO, speed_units(north) + ZERO, speed_units(gust)
    speed = speed_units(np.hypot(east, north))
    direction = from_direction(east, north)
    return {
        # Two parts and the gust: what the page can blend as it blends snow.
        "east": packed(e),
        "north": packed(n),
        "gust": packed(g),
        "partsOneFile": packed(e, n, g),
        # Speed and a compass direction: what a person reads.
        "speed": packed(speed),
        "direction": packed(direction),
        "speedDirectionOneFile": packed(speed, direction, g),
        "raw": 3 * 2 * e.size,
    }


def direction_blend_error(east: np.ndarray, north: np.ndarray) -> dict:
    """What blending compass directions as plain numbers does, halfway between neighbours.

    Halfway between two samples the wind is the mean of their two winds.
    A page that blends the stored degrees instead gets the mean of two
    numbers, which is wrong by half a turn wherever the pair lies either
    side of north.
    """
    worst, crossing, pairs = 0.0, 0, 0
    for a_e, a_n, b_e, b_n in (
        (east[:, :-1], north[:, :-1], east[:, 1:], north[:, 1:]),
        (east[:-1], north[:-1], east[1:], north[1:]),
    ):
        true = np.degrees(np.arctan2(-(a_e + b_e), -(a_n + b_n))) % 360
        a = np.degrees(np.arctan2(-a_e, -a_n)) % 360
        b = np.degrees(np.arctan2(-b_e, -b_n)) % 360
        error = np.abs((a + b) / 2 - true)
        error = np.minimum(error, 360 - error)
        worst = max(worst, float(error.max()))
        crossing += int((np.abs(a - b) > 180).sum())
        pairs += a.size
    return {"pairs": pairs, "pairsEitherSideOfNorth": crossing, "worstDegrees": round(worst, 1)}


# -------------------------------------------------------------- stations


def station_readings(cache: Path, days: list[datetime]) -> list[dict]:
    """Every wind reading the box's stations gave on these days."""
    stations = json.loads(STATIONS.read_text())["nws"]
    start = min(days)
    end = max(days) + timedelta(days=1, minutes=30)
    stamp = "%Y-%m-%dT%H:%M:%SZ"
    readings = []
    for station in stations:
        url = NWS.format(id=station["id"], start=start.strftime(stamp), end=end.strftime(stamp))
        path = cache / "nws" / f"{station['id']}_{start:%Y%m%d}_{end:%Y%m%d}.json"
        try:
            body = json.loads(cached(path, lambda: get(url)))
        except (urllib.error.URLError, TimeoutError, ConnectionError, json.JSONDecodeError):
            continue
        for feature in body.get("features", []):
            p = feature["properties"]
            speed = (p.get("windSpeed") or {}).get("value")
            if speed is None or not feature.get("geometry"):
                continue
            lon, lat = feature["geometry"]["coordinates"]
            gust = (p.get("windGust") or {}).get("value")
            readings.append(
                {
                    "id": station["id"],
                    "name": station["name"],
                    "elevation": station["elevation"],
                    "lon": lon,
                    "lat": lat,
                    "when": datetime.fromisoformat(p["timestamp"]),
                    # The weather service sends kilometres an hour.
                    "speed": speed / 3.6,
                    "gust": None if gust is None else gust / 3.6,
                    "direction": (p.get("windDirection") or {}).get("value"),
                }
            )
    return readings


def nearest(readings: list[dict], when: datetime) -> dict[str, dict]:
    """For each station, its reading closest to an hour, if one is close enough."""
    best: dict[str, dict] = {}
    for reading in readings:
        gap = abs(reading["when"] - when)
        if gap <= NEAR and (reading["id"] not in best or gap < abs(best[reading["id"]]["when"] - when)):
            best[reading["id"]] = reading
    return best


def compare(pairs: list[dict]) -> dict:
    """Model against stations over a set of (station, hour) pairs. Speeds in metres a second."""
    if not pairs:
        return {"pairs": 0}
    station = np.array([p["station"] for p in pairs])
    out = {
        "pairs": len(pairs),
        "stations": len({p["id"] for p in pairs}),
        "stationMean": round(float(station.mean()), 2),
    }
    for name in ("model10", "model80"):
        model = np.array([p[name] for p in pairs])
        out[name] = {
            "mean": round(float(model.mean()), 2),
            "bias": round(float((model - station).mean()), 2),
            "meanError": round(float(np.abs(model - station).mean()), 2),
            "correlation": round(float(np.corrcoef(model, station)[0, 1]), 2),
        }
    gusts = [p for p in pairs if p["stationGust"] is not None]
    if gusts:
        s = np.array([p["stationGust"] for p in gusts])
        m = np.array([p["modelGust"] for p in gusts])
        out["gust"] = {
            "pairs": len(gusts),
            "stationMean": round(float(s.mean()), 2),
            "mean": round(float(m.mean()), 2),
            "bias": round(float((m - s).mean()), 2),
            "meanError": round(float(np.abs(m - s).mean()), 2),
        }
    turned = [p for p in pairs if p["stationDirection"] is not None and p["station"] >= 3 and p["model10"] >= 1]
    if turned:
        d = np.abs(np.array([p["stationDirection"] - p["modelDirection"] for p in turned])) % 360
        out["direction"] = {
            "pairs": len(turned),
            "meanErrorDegrees": round(float(np.minimum(d, 360 - d).mean()), 1),
        }
    return out


def from_the_others(pairs: list[dict]) -> list[dict]:
    """Each station's speed guessed from the other stations that hour, nearer ones counting more.

    This is what blending the stations into a field would show at a place
    with no station: the test leaves each station out in turn and asks the
    rest. A station counts by one over the square of its distance.
    """
    by_hour: dict[int, list[dict]] = {}
    for p in pairs:
        by_hour.setdefault(p["hour"], []).append(p)
    out = []
    for group in by_hour.values():
        if len(group) < 2:
            continue
        lon = np.radians([p["lon"] for p in group])
        lat = np.radians([p["lat"] for p in group])
        speed = np.array([p["station"] for p in group])
        x = 6371.0 * lon * math.cos(float(lat.mean()))
        y = 6371.0 * lat
        distance = np.hypot(x[:, None] - x[None, :], y[:, None] - y[None, :])
        # Two sensors on one mast would answer for each other, so they are kept apart.
        weight = np.where(distance > 0.2, 1 / np.maximum(distance, 0.2) ** 2, 0)
        guess = weight @ speed / np.maximum(weight.sum(axis=1), 1e-12)
        for p, g, w in zip(group, guess, weight.sum(axis=1)):
            if w > 0:
                out.append({"elevation": p["elevation"], "station": p["station"], "guess": float(g)})
    return out


def compare_guess(guesses: list[dict]) -> dict:
    if not guesses:
        return {"pairs": 0}
    station = np.array([g["station"] for g in guesses])
    guess = np.array([g["guess"] for g in guesses])
    return {
        "pairs": len(guesses),
        "bias": round(float((guess - station).mean()), 2),
        "meanError": round(float(np.abs(guess - station).mean()), 2),
        "correlation": round(float(np.corrcoef(guess, station)[0, 1]), 2),
    }


# ------------------------------------------------------------------ a day


def measure(cache: Path, days: list[datetime]) -> dict:
    readings = station_readings(cache, days)
    grid: ModelGrid | None = None
    hours, pairs, summaries = [], [], []
    for day in days:
        kept = []
        for hour in range(24):
            when = day + timedelta(hours=hour)
            fetched = fetch_hour(cache, when)
            fields = {}
            for name, message in fetched["messages"].items():
                fields[name], keys = decode(message)
                if not keys["uvRelativeToGrid"] and name != "gust":
                    raise ValueError("this script expects wind along the model's grid")
            grid = grid or ModelGrid(keys)
            east, north = grid.turn(blend(fields["u10"], grid.row, grid.column), blend(fields["v10"], grid.row, grid.column))
            gust = blend(fields["gust"], grid.row, grid.column)
            speed = np.hypot(east, north)
            kept.append((east, north, speed, gust))
            hours.append(
                {
                    "for": when.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "fetchedBytes": fetched["bytes"],
                    "fetchedBytesFor10mAndGust": sum(len(fetched["messages"][n]) for n in ("u10", "v10", "gust")),
                    "meanSpeed": round(float(speed.mean()), 2),
                    "maxSpeed": round(float(speed.max()), 2),
                    "maxGust": round(float(gust.max()), 2),
                    "bytes": sizes(east, north, gust),
                    "directionBlend": direction_blend_error(east, north),
                }
            )
            for reading in nearest(readings, when).values():
                row, column = grid.position_lonlat(reading["lon"], reading["lat"])
                # Near a station the two grids' norths differ by under a degree; the
                # station's direction is from true north, so the model's is too here.
                u10, v10 = float(blend(fields["u10"], row, column)), float(blend(fields["v10"], row, column))
                u80, v80 = float(blend(fields["u80"], row, column)), float(blend(fields["v80"], row, column))
                lon0 = keys["LoVInDegrees"] - 360
                skew = math.radians((reading["lon"] - lon0) * math.sin(math.radians(keys["LaDInDegrees"])))
                true_e = u10 * math.cos(skew) + v10 * math.sin(skew)
                true_n = -u10 * math.sin(skew) + v10 * math.cos(skew)
                pairs.append(
                    {
                        "id": reading["id"],
                        "hour": len(hours),
                        "lon": reading["lon"],
                        "lat": reading["lat"],
                        "elevation": reading["elevation"],
                        "station": reading["speed"],
                        "stationGust": reading["gust"],
                        "stationDirection": reading["direction"],
                        "model10": math.hypot(u10, v10),
                        "model80": math.hypot(u80, v80),
                        "modelGust": float(blend(fields["gust"], row, column)),
                        "modelDirection": math.degrees(math.atan2(-true_e, -true_n)) % 360,
                    }
                )
        # A day in one snapshot: the mean wind as two parts, the mean speed and the strongest gust.
        mean_east, mean_north, mean_speed = (np.mean([k[i] for k in kept], axis=0) for i in range(3))
        strongest = np.max([k[3] for k in kept], axis=0)
        summaries.append(
            {
                "day": day.strftime("%Y-%m-%d"),
                "bytes": packed(
                    speed_units(mean_east) + ZERO,
                    speed_units(mean_north) + ZERO,
                    speed_units(mean_speed),
                    speed_units(strongest),
                ),
            }
        )
    assert grid is not None
    by_station = {}
    for p in pairs:
        by_station.setdefault(p["id"], []).append(p)
    names = {r["id"]: r["name"] for r in readings}
    guesses = from_the_others(pairs)
    return {
        "days": [d.strftime("%Y-%m-%d") for d in days],
        "grid": {"columns": int(grid.row.shape[1]), "rows": int(grid.row.shape[0]), "spacing": SPACING},
        "model": {
            "cellMetres": grid.keys["DxInMetres"],
            "cellsInBox": grid.cells_in_box(),
            "windAlongItsOwnGrid": bool(grid.keys["uvRelativeToGrid"]),
            # How far the model's grid north is turned from the terrain grid's, in the middle of the box.
            "gridTurnDegrees": round(
                math.degrees(
                    math.atan2(
                        grid.north_x[grid.row.shape[0] // 2, grid.row.shape[1] // 2],
                        grid.north_y[grid.row.shape[0] // 2, grid.row.shape[1] // 2],
                    )
                ),
                2,
            ),
        },
        "daySummaries": summaries,
        "hours": hours,
        "stations": {
            "asked": len(json.loads(STATIONS.read_text())["nws"]),
            "withWind": len({r["id"] for r in readings}),
            "withWindHigh": len({r["id"] for r in readings if r["elevation"] >= HIGH}),
            "all": compare(pairs),
            "high": compare([p for p in pairs if p["elevation"] >= HIGH]),
            "lower": compare([p for p in pairs if p["elevation"] < HIGH]),
            "fromTheOthers": {
                "all": compare_guess(guesses),
                "high": compare_guess([g for g in guesses if g["elevation"] >= HIGH]),
                "lower": compare_guess([g for g in guesses if g["elevation"] < HIGH]),
            },
            "each": {
                f"{sid} {names[sid]}": {"elevation": ps[0]["elevation"], **compare(ps)}
                for sid, ps in sorted(by_station.items(), key=lambda item: -item[1][0]["elevation"])
            },
        },
    }


def spread(values: list[float]) -> str:
    return f"{min(values):,.0f} | {sum(values) / len(values):,.0f} | {max(values):,.0f}"


def write_markdown(result: dict) -> str:
    hours = result["hours"]
    lines = [
        "# Wind snapshot sizes, and the model against the stations",
        "",
        "Written by `pipeline/bench/bench_wind.py`. Do not edit by hand. What the numbers mean is in"
        " [the benchmark page](../../../docs/benchmarks/wind-source.md).",
        "",
        f"Days: {', '.join(result['days'])} (UTC), {len(hours)} hours of the HRRR analysis."
        f" The model's cells are {result['model']['cellMetres'] / 1000:g} km wide and {result['model']['cellsInBox']:,}"
        " of them have their centre in the box.",
        "",
        "## An hour of wind, in bytes",
        "",
        f"On the grid of ADR 028, {result['grid']['columns']} x {result['grid']['rows']} samples, a stored unit a tenth"
        " of a metre a second, the terrain tile's packing and brotli.",
        "",
        "| What is written | Least | Mean | Most |",
        "| --- | ---: | ---: | ---: |",
    ]
    labels = {
        "east": "The part of the wind to the east, alone",
        "north": "The part to the north, alone",
        "gust": "Gust, alone",
        "partsOneFile": "East, north and gust in one file",
        "speed": "Speed, alone",
        "direction": "Direction in degrees, alone",
        "speedDirectionOneFile": "Speed, direction and gust in one file",
        "raw": "Three grids as plain numbers",
    }
    for key, label in labels.items():
        lines.append(f"| {label} | {spread([h['bytes'][key] for h in hours])} |")
    three = [h["bytes"]["east"] + h["bytes"]["north"] + h["bytes"]["gust"] for h in hours]
    lines.append(f"| East, north and gust as three files | {spread(three)} |")
    lines += [
        "",
        f"Fetched from NOAA for an hour: {spread([h['fetchedBytesFor10mAndGust'] for h in hours])} bytes"
        " (least, mean, most) for the 10 m wind and the gust.",
        "",
        "A day in one snapshot (the mean wind as two parts, the mean speed and the strongest gust, four grids in one"
        f" file): {', '.join(f'{d["bytes"]:,}' for d in result['daySummaries'])} bytes for the days above.",
        "",
        f"The model gives wind along its own grid, whose north is {abs(result['model']['gridTurnDegrees'])} degrees from"
        " the terrain grid's north in the middle of the box. The script turns it.",
        "",
        "Blending compass directions as plain numbers: of"
        f" {sum(h['directionBlend']['pairs'] for h in hours):,} pairs of neighbouring samples,"
        f" {sum(h['directionBlend']['pairsEitherSideOfNorth'] for h in hours):,} lie either side of north, and the worst"
        f" blend is {max(h['directionBlend']['worstDegrees'] for h in hours)} degrees from the true one.",
        "",
        "## The model against the stations",
        "",
        f"{result['stations']['asked']} stations asked, {result['stations']['withWind']} gave wind,"
        f" {result['stations']['withWindHigh']} of them at or above {HIGH:,} m. Speeds in metres a second. A pair is one"
        " station and one hour.",
        "",
        "| Stations | Pairs | Station mean | Model 10 m mean | Bias | Mean error | Correlation | Model 80 m mean | Bias | Mean error |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]

    def row(label: str, c: dict) -> str:
        if not c.get("pairs"):
            return f"| {label} | 0 | | | | | | | | |"
        a, b = c["model10"], c["model80"]
        return (
            f"| {label} | {c['pairs']:,} | {c['stationMean']} | {a['mean']} | {a['bias']:+} | {a['meanError']} |"
            f" {a['correlation']} | {b['mean']} | {b['bias']:+} | {b['meanError']} |"
        )

    s = result["stations"]
    lines += [row("All", s["all"]), row(f"At or above {HIGH:,} m", s["high"]), row(f"Below {HIGH:,} m", s["lower"])]
    for group, label in (("all", "All"), ("high", f"At or above {HIGH:,} m")):
        gust, direction = s[group].get("gust"), s[group].get("direction")
        if gust:
            lines += [
                "",
                f"Gusts, {label.lower()}: {gust['pairs']:,} pairs, station mean {gust['stationMean']}, model mean"
                f" {gust['mean']}, bias {gust['bias']:+}, mean error {gust['meanError']}.",
            ]
        if direction:
            lines += [
                "",
                f"Direction, {label.lower()}, where the station read 3 m/s or more: {direction['pairs']:,} pairs,"
                f" mean error {direction['meanErrorDegrees']} degrees.",
            ]
    others = s["fromTheOthers"]
    lines += [
        "",
        "### The stations blended, tested on each other",
        "",
        "Each station's speed guessed from the other stations that hour, nearer ones counting more. This is what a"
        " field blended from the stations would show where there is no station.",
        "",
        "| Stations | Pairs | Bias | Mean error | Correlation |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for group, label in (("all", "All"), ("high", f"At or above {HIGH:,} m"), ("lower", f"Below {HIGH:,} m")):
        o = others[group]
        if o.get("pairs"):
            lines.append(f"| {label} | {o['pairs']:,} | {o['bias']:+} | {o['meanError']} | {o['correlation']} |")
    lines += [
        "",
        "### Each station",
        "",
        "| Station | Elevation, m | Pairs | Station mean | Model 10 m mean | Bias | Mean error | Correlation | Model 80 m mean | Bias | Mean error |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for name, c in s["each"].items():
        lines.append(row(f"{name} | {c['elevation']:,}", c))
    lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("days", nargs="+", help="days in UTC, as 2026-12-21, within the last week")
    parser.add_argument("--cache", type=Path, default=Path("wind-cache"), help="where fetched files are kept")
    args = parser.parse_args()
    days = [datetime.strptime(d, "%Y-%m-%d").replace(tzinfo=timezone.utc) for d in args.days]
    result = measure(args.cache, days)
    RESULTS.mkdir(exist_ok=True)
    (RESULTS / "wind.json").write_text(json.dumps(result, indent=2) + "\n")
    (RESULTS / "wind.md").write_text(write_markdown(result))
    print(write_markdown(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
