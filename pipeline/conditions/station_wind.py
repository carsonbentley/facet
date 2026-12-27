"""The day's check of the model's wind against the stations (ADR 029).

Nothing on the map is corrected by the stations. Once a day, with the
day's summary, the job writes down how far the model was from each of
them: for every weather service station the archive pulls, the station's
mean speed over the hours it reported and the model's mean speed at the
same hours, at the sample of the snapshot grid nearest the station. The
strongest gust of each is beside them. The page can then say what the
shown wind is worth on a summit, on a ridge and in the trees that day.

A station's reading counts for an hour if it was taken within half an
hour of it, and the nearest reading is the one used. A station that gave
no wind is listed without one, so "silent" can be told from "not asked".

The stations are asked for the day again here, not read from the weather
archive: the service keeps a week, a summary is made a day or two after
its hours, and the archive is kept for what the service will have dropped.

Standard library and numpy only.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Callable

import numpy as np

import snapshot_grid as box_grid

NWS = "https://api.weather.gov/stations/{id}/observations?start={start}&end={end}&limit=500"
USER_AGENT = "facet-conditions"
NEAR = timedelta(minutes=30)
# A station more than this far from every sample is outside the box.
FARTHEST_METERS = 1.5 * box_grid.SPACING
TRIES = 2
TIMEOUT_SECONDS = 20
# Between two stations, as the weather archive leaves.
PAUSE_SECONDS = 0.2
# After this many stations in a row that the service did not answer for,
# or this long in all, the rest are not asked. The check is a note on the
# day's summary, and it must not hold up the snow and the hours of wind.
GIVE_UP_AFTER = 5
MOST_SECONDS = 360.0
# What the service's units are in metres a second.
UNITS = {"wmoUnit:km_h-1": 1 / 3.6, "wmoUnit:m_s-1": 1.0}

# Fetches a URL as text, or raises OSError.
Fetch = Callable[[str], str]


def fetch(url: str) -> str:
    for attempt in range(TRIES):
        if attempt:
            time.sleep(2.0)
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/geo+json"})
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
                return response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as error:
            if error.code < 500:
                raise
            failure: OSError = error
        except OSError as error:
            failure = error
    raise failure


def url_for(station: str, first: datetime, last: datetime) -> str:
    """One request for a station's readings from half an hour before `first` to half an hour after `last`."""
    form = "%Y-%m-%dT%H:%M:%SZ"
    return NWS.format(id=station, start=(first - NEAR).strftime(form), end=(last + NEAR).strftime(form))


def metres_a_second(quantity) -> float | None:
    """A speed as the service gives it, or None if it gave none or in a unit not known here."""
    if not isinstance(quantity, dict) or quantity.get("value") is None:
        return None
    scale = UNITS.get(quantity.get("unitCode"))
    return None if scale is None else float(quantity["value"]) * scale


def readings(body: str) -> list[dict]:
    """Every reading of the answer that has a wind speed: when, where, speed and gust in metres a second."""
    out = []
    for feature in json.loads(body).get("features", []):
        about = feature.get("properties") or {}
        speed = metres_a_second(about.get("windSpeed"))
        place = (feature.get("geometry") or {}).get("coordinates")
        if speed is None or not place or not about.get("timestamp"):
            continue
        when = datetime.fromisoformat(about["timestamp"]).astimezone(timezone.utc)
        out.append(
            {
                "when": when,
                "longitude": float(place[0]),
                "latitude": float(place[1]),
                "speed": speed,
                "gust": metres_a_second(about.get("windGust")),
            }
        )
    return out


def by_hour(read: list[dict], hours: list[datetime]) -> dict[datetime, dict]:
    """For each hour, the reading nearest it, if one was taken within half an hour."""
    paired = {}
    for hour in hours:
        near = [reading for reading in read if abs(reading["when"] - hour) <= NEAR]
        if near:
            paired[hour] = min(near, key=lambda reading: abs(reading["when"] - hour))
    return paired


class Samples:
    """Finds the sample of the snapshot grid nearest a place given in degrees."""

    def __init__(self):
        self.longitude, self.latitude = box_grid.to_lonlat(*box_grid.samples())

    def nearest(self, longitude: float, latitude: float) -> tuple[int, int] | None:
        """Row and column of the nearest sample, or None for a place outside the box."""
        # Metres to a degree here, near enough to choose between samples 500 m apart.
        east = (self.longitude - longitude) * 111_320.0 * np.cos(np.radians(latitude))
        north = (self.latitude - latitude) * 110_950.0
        away = np.hypot(east, north)
        row, column = np.unravel_index(np.argmin(away), away.shape)
        return (int(row), int(column)) if away[row, column] <= FARTHEST_METERS else None


def one_station(read: list[dict], hours: dict[datetime, list[np.ndarray]], samples: Samples) -> dict | None:
    """A station's day beside the model's, or None if it has no reading at an hour the model has a value for."""
    paired = by_hour(read, sorted(hours))
    if not paired:
        return None
    first = next(iter(paired.values()))
    sample = samples.nearest(first["longitude"], first["latitude"])
    if sample is None:
        return None
    station, model, model_gust = [], [], []
    for hour, reading in paired.items():
        east, north, gust = (grid[sample] for grid in hours[hour])
        if not (np.isfinite(east) and np.isfinite(north)):
            continue
        station.append(reading["speed"])
        model.append(float(np.hypot(east, north)))
        if np.isfinite(gust):
            model_gust.append(float(gust))
    if not station:
        return None
    row = {
        "hours": len(station),
        "station": round(sum(station) / len(station), 1),
        "model": round(sum(model) / len(model), 1),
    }
    # The gusts are each one's strongest of the whole day, whichever hours the other has.
    gusts = [reading["gust"] for reading in read if reading["gust"] is not None]
    if gusts:
        row["stationGust"] = round(max(gusts), 1)
    if model_gust:
        row["modelGust"] = round(max(model_gust), 1)
    return row


def compare(
    stations: list[dict],
    hours: dict[datetime, list[np.ndarray]],
    fetch: Fetch = fetch,
    say=print,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> dict | None:
    """The check as it is written into a summary's snapshot.json, or None if no station could be compared.

    `hours` is each hour of the day that went into the summary with its
    three grids in metres a second: east part, north part and gust.
    """
    if not hours:
        return None
    samples = Samples()
    first, last = min(hours), max(hours)
    rows, differences = [], []
    failed_in_a_row, asked, began = 0, 0, clock()
    for station in stations:
        row = {"id": station["id"], "name": station["name"], "elevation": station["elevation"]}
        rows.append(row)
        if failed_in_a_row >= GIVE_UP_AFTER or clock() - began > MOST_SECONDS:
            continue
        if asked:
            sleep(PAUSE_SECONDS)
        asked += 1
        try:
            read = readings(fetch(url_for(station["id"], first, last)))
        except urllib.error.HTTPError as error:
            if error.code >= 500:
                failed_in_a_row += 1
            # Under 500 the service answered: it has nothing for this station.
            continue
        except (OSError, ValueError, KeyError, TypeError):
            failed_in_a_row += 1
            continue
        failed_in_a_row = 0
        compared = one_station(read, hours, samples)
        if compared is not None:
            row.update(compared)
            differences.append(compared["model"] - compared["station"])
    if asked < len(stations):
        say(f"  The weather service stopped answering: {asked} of {len(stations)} stations were asked.")
    if not differences:
        say("  No station could be compared; the summary goes out without the station check.")
        return None
    return {
        "unit": "m/s",
        "source": "National Weather Service API, station observations as received",
        "what": (
            "each station's mean wind speed over the hours it reported, and the model's mean speed "
            "at the same hours at the nearest sample; each one's strongest gust of the day"
        ),
        "asked": asked,
        "compared": len(differences),
        "meanDifference": round(sum(abs(d) for d in differences) / len(differences), 1),
        "meanModelLessStation": round(sum(differences) / len(differences), 1),
        "stations": rows,
    }
