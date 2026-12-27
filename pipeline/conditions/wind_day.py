"""The summary of each day's wind, kept for good (ADR 029).

The hours of wind leave the index after 30 days. What stays is one snapshot
a day in the layer `wind-day`: for 06:00 UTC, the 24 hourly snapshots that
end with that hour. Those are the same 24 hours as the day's new snow from
SNODAS, so a day's snowfall can be set beside the wind that moved it.

    <out>/wind-day/<year>/<month>/<day>/0600/grid.bin        four grids in one FCG2 file
    <out>/wind-day/<year>/<month>/<day>/0600/snapshot.json   what it is, and how many hours went in

The four grids are the mean wind's part to the east and to the north, the
mean speed, and the strongest gust, in tenths of a metre a second. The two
parts are stored with 30,000 added, as an hour's are. The mean of the parts
is where the air went over the day; the mean speed is how hard it blew. A
wind that blew as hard from the west as from the east has no mean part and
a great mean speed, so both are kept.

A summary is made from the hourly snapshots as they were published, not
from the model's files again. It is made when the index lists all 24 hours,
or a day after its moment from the hours there are, and `snapshot.json`
says how many. A day with no hour listed gets none. One that cannot be made
is left for the next run and never fails it.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable

import numpy as np

import hrrr
import snapshot_grid as box_grid
import snapshot_index as index_file
import wind

LAYER = "wind-day"
# The hour of the day, in UTC, a summary is for: SNODAS's hour.
HOUR = 6
HOURS = 24
# The grids of a summary, in the file's order: name, and what was added.
GRIDS = (("east", wind.ZERO), ("north", wind.ZERO), ("speed", 0), ("gust", 0))
# How long after its moment a summary is made from fewer than 24 hours.
WAIT = timedelta(days=1)
# How many summaries one run makes, oldest first. Each asks every station
# for its day, so a first run with a week to make would be a long one.
MOST_A_RUN = 3

# The bytes of a published snapshot's grid.bin, given its folder as the
# index names it. Brotli's or already through its decoder. Raises OSError
# if it cannot be had.
ReadGrid = Callable[[str], bytes]
# The day's difference from the stations: given the moment of each hour and
# its three grids in metres a second, what goes under `stationCheck`, or None.
Check = Callable[[dict], "dict | None"]


def moment_of(text: str) -> datetime:
    return datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def day_of(hour: datetime) -> datetime:
    """The summary an hour belongs to: the first 06:00 UTC at or after it."""
    at_six = hour.replace(hour=HOUR, minute=0, second=0, microsecond=0)
    return at_six if hour <= at_six else at_six + timedelta(days=1)


def hours_of(moment: datetime) -> list[datetime]:
    """The 24 hours of a summary, oldest first, ending with its own moment."""
    return [moment - timedelta(hours=back) for back in range(HOURS - 1, -1, -1)]


def listed_hours(index: dict) -> dict[datetime, str]:
    """Every hour of wind the index lists, with its folder."""
    snapshots = index["layers"].get(wind.LAYER, {}).get("snapshots", [])
    return {moment_of(entry["for"]): entry["folder"] for entry in snapshots}


def days_to_make(index: dict, now: datetime) -> list[datetime]:
    """The summaries that can be made now and the index does not list, oldest first.

    Any day with an hour still in the index is looked at, so a week of
    missed runs mends itself, as it does for snow.
    """
    listed = listed_hours(index)
    ready = []
    for moment in sorted({day_of(hour) for hour in listed}):
        if moment > now or index_file.has(index, LAYER, wind.stamp(moment)):
            continue
        there = sum(hour in listed for hour in hours_of(moment))
        if there == HOURS or now >= moment + WAIT:
            ready.append(moment)
    return ready


def decode(data: bytes) -> list[np.ndarray]:
    """The three grids of a published hour in metres a second, from its grid.bin."""
    if data[:4] != box_grid.MAGIC_MANY:
        import brotli

        data = brotli.decompress(data)
    grids = box_grid.unpack_many(data)
    if len(grids) != len(wind.GRIDS):
        raise ValueError(f"an hour of wind holds {len(wind.GRIDS)} grids, and this file holds {len(grids)}")
    return wind.from_stored(grids)


def summarize(hours: list[list[np.ndarray]]) -> list[np.ndarray]:
    """The four grids of a day in metres a second, from each hour's east part, north part and gust.

    A sample an hour has no value for is left out of that sample's means.
    One that no hour has a value for has none in the summary.
    """
    east = np.stack([hour[0] for hour in hours])
    north = np.stack([hour[1] for hour in hours])
    gust = np.stack([hour[2] for hour in hours])

    def mean(values: np.ndarray) -> np.ndarray:
        known = np.isfinite(values)
        count = known.sum(axis=0)
        total = np.where(known, values, 0.0).sum(axis=0)
        return np.where(count > 0, total / np.maximum(count, 1), np.nan)

    strongest = np.where(np.isfinite(gust).any(axis=0), np.nanmax(np.where(np.isfinite(gust), gust, -np.inf), axis=0), np.nan)
    return [mean(east), mean(north), mean(np.hypot(east, north)), strongest]


def stored_grids(summary: list[np.ndarray]) -> list[np.ndarray]:
    return [box_grid.to_stored(values / wind.UNIT_SIZE + added) for values, (_, added) in zip(summary, GRIDS)]


def describe(grids: list[np.ndarray], moment: datetime, made: str, went_in: list[datetime], check: dict | None) -> dict:
    """What snapshot.json says about a day of wind."""
    rows, columns = grids[0].shape
    about = []
    for stored, (name, added) in zip(grids, GRIDS):
        valued = stored[stored != box_grid.NO_VALUE].astype(np.int64) - added
        about.append(
            {
                "name": name,
                "added": added,
                "least": int(valued.min()) if valued.size else None,
                "greatest": int(valued.max()) if valued.size else None,
                "withoutValue": int(stored.size - valued.size),
            }
        )
    wanted = hours_of(moment)
    description = {
        "format": wind.SNAPSHOT_FORMAT,
        "layer": LAYER,
        "for": wind.stamp(moment),
        "made": made,
        "newestInput": wind.stamp(went_in[-1]),
        "grid": {
            "crs": box_grid.CRS,
            "west": box_grid.BOX_WEST,
            "north": box_grid.BOX_NORTH,
            "spacing": box_grid.SPACING,
            "columns": columns,
            "rows": rows,
        },
        "unit": wind.UNIT,
        "unitSize": wind.UNIT_SIZE,
        "grids": about,
        # The hours the summary covers, how many of them went in, and which did not.
        "hours": {
            "from": wind.stamp(wanted[0]),
            "to": wind.stamp(wanted[-1]),
            "of": HOURS,
            "in": len(went_in),
            "lacking": [wind.stamp(hour) for hour in wanted if hour not in went_in],
        },
        "source": {
            "name": "HRRR",
            "what": (
                "the mean and the strongest of the hourly wind snapshots: the model's wind 10 m above "
                "the ground and its gust, on cells 3 km wide, not corrected"
            ),
            "from": f"the snapshots of the layer {wind.LAYER}",
            "cite": hrrr.CITATION,
        },
    }
    if check is not None:
        description["stationCheck"] = check
    return description


def make_day(
    out: Path, index: dict, moment: datetime, read_grid: ReadGrid, made: str, check: Check | None, say
) -> dict:
    """Writes the folder of one day's summary. Returns the index that lists it."""
    listed = listed_hours(index)
    went_in = [hour for hour in hours_of(moment) if hour in listed]
    hours = {}
    for hour in went_in:
        local = out / listed[hour] / "grid.bin"
        # An hour made by this run is on the disk and not in the bucket yet.
        hours[hour] = decode(local.read_bytes() if local.exists() else read_grid(listed[hour]))
    grids = stored_grids(summarize(list(hours.values())))
    description = describe(grids, moment, made, went_in, check(hours) if check else None)
    folder = index_file.folder_for(index, LAYER, wind.stamp(moment))
    target = out / folder
    target.mkdir(parents=True, exist_ok=True)
    packed = box_grid.compress(box_grid.pack_many(grids))
    (target / "grid.bin").write_bytes(packed)
    (target / "snapshot.json").write_text(json.dumps(description, indent=1) + "\n")
    entry = {"for": wind.stamp(moment), "made": made, "newestInput": description["newestInput"], "folder": folder}
    speed, gust = description["grids"][2]["greatest"], description["grids"][3]["greatest"]
    say(
        f"  {folder}: {len(packed):,} bytes from {len(went_in)} of {HOURS} hours, "
        f"greatest mean speed {speed * wind.UNIT_SIZE:.1f} m/s, strongest gust {gust * wind.UNIT_SIZE:.1f} m/s"
    )
    return index_file.with_snapshot(index, LAYER, wind.UNIT, entry)


def make_days(
    out: Path, index: dict, now: datetime, read_grid: ReadGrid, check: Check | None = None, say=print, most: int = MOST_A_RUN
) -> tuple[dict, int]:
    """Makes the summaries that are due, up to `most` of them. Returns the new index and how many were made."""
    made_days = 0
    for moment in days_to_make(index, now)[:most]:
        try:
            if made_days == 0:
                say("wind-day:")
            index = make_day(out, index, moment, read_grid, wind.stamp(now.replace(microsecond=0)), check, say)
            made_days += 1
        # Whatever went wrong is that day's alone, and the next run tries it again.
        except Exception as error:
            say(f"wind-day {wind.stamp(moment)}: could not be made ({type(error).__name__}: {error}). Left for the next run.")
    return index, made_days
