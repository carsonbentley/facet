"""The hourly wind snapshots of the conditions job (ADR 029).

For each hour of the last two days that the index does not list, the
model's wind is read from NOAA's archive, put on the snapshot grid and
written as one folder:

    <out>/wind/<year>/<month>/<day>/<hour>00/grid.bin        three grids in one FCG2 file
    <out>/wind/<year>/<month>/<day>/<hour>00/snapshot.json   what it is and the model run it came from

The three grids are the wind's part to the east, its part to the north and
the gust, in tenths of a metre a second. A part can be negative, so it is
stored with 30,000 added. The gust is stored as it is.

An hour the archive does not hold yet, or one that will not read, is left
out and tried again by every run for two days. It never fails the run.
The index lists the last 30 days of hours. Older ones leave the listing
and their folders stay until a person cleans up.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta
from pathlib import Path
from typing import Callable

import numpy as np

import hrrr
import snapshot_grid as box_grid
import snapshot_index as index_file

LAYER = "wind"
UNIT = "m/s"
# A stored unit is a tenth of a metre a second. The model's own files step
# by a sixteenth, so nothing is lost.
UNIT_SIZE = 0.1
# What is added to a part of the wind before it is stored.
ZERO = 30_000
# The grids of a snapshot, in the file's order: name, and what was added.
GRIDS = (("east", ZERO), ("north", ZERO), ("gust", 0))
SNAPSHOT_FORMAT = "facet-conditions-snapshot/1"

# How far back a run looks for an hour the index lacks.
LOOK_BACK_HOURS = 48
# How many days of hours the index lists.
LISTED_DAYS = 30

# Reads the model's wind at an hour, or None if the archive lacks it.
ReadHour = Callable[[datetime], "hrrr.Hour | None"]


def stamp(when: datetime) -> str:
    return when.strftime("%Y-%m-%dT%H:%M:%SZ")


def hours_to_look_at(now: datetime, look_back: int = LOOK_BACK_HOURS) -> list[datetime]:
    """The whole hours a run looks at, oldest first, ending with the hour that has just begun."""
    last = now.replace(minute=0, second=0, microsecond=0)
    return [last - timedelta(hours=back) for back in range(look_back - 1, -1, -1)]


def oldest_listed(now: datetime) -> str:
    """The moment before which hours of wind leave the index."""
    return stamp(now.replace(minute=0, second=0, microsecond=0) - timedelta(days=LISTED_DAYS))


def stored_grids(east: np.ndarray, north: np.ndarray, gust: np.ndarray) -> list[np.ndarray]:
    """An hour's wind in metres a second as the three grids of whole numbers a snapshot holds."""
    return [
        box_grid.to_stored(values / UNIT_SIZE + added)
        for values, (_, added) in zip((east, north, gust), GRIDS)
    ]


def from_stored(grids: list[np.ndarray]) -> list[np.ndarray]:
    """The grids of a snapshot back in metres a second, NaN where there is no value."""
    out = []
    for stored, (_, added) in zip(grids, GRIDS):
        values = (stored.astype(np.float64) - added) * UNIT_SIZE
        values[stored == box_grid.NO_VALUE] = np.nan
        out.append(values)
    return out


def describe(grids: list[np.ndarray], moment: str, made: str, hour: hrrr.Hour) -> dict:
    """What snapshot.json says about an hour of wind."""
    rows, columns = grids[0].shape
    about = []
    for stored, (name, added) in zip(grids, GRIDS):
        valued = stored[stored != box_grid.NO_VALUE].astype(np.int64) - added
        about.append(
            {
                "name": name,
                "added": added,
                # In stored units with what was added taken off again: tenths of a metre a second.
                "least": int(valued.min()) if valued.size else None,
                "greatest": int(valued.max()) if valued.size else None,
                "withoutValue": int(stored.size - valued.size),
            }
        )
    return {
        "format": SNAPSHOT_FORMAT,
        "layer": LAYER,
        "for": moment,
        "made": made,
        "newestInput": moment,
        "grid": {
            "crs": box_grid.CRS,
            "west": box_grid.BOX_WEST,
            "north": box_grid.BOX_NORTH,
            "spacing": box_grid.SPACING,
            "columns": columns,
            "rows": rows,
        },
        "unit": UNIT,
        "unitSize": UNIT_SIZE,
        "grids": about,
        "source": {
            "name": "HRRR",
            "what": "the model's wind 10 m above the ground and its gust, on cells 3 km wide, not corrected",
            "run": moment,
            "forecastHour": 0,
            "file": hour.url.rsplit("/", 1)[1],
            "url": hour.url,
            "cite": hrrr.CITATION,
        },
    }


def make_hour(out: Path, index: dict, when: datetime, hour: hrrr.Hour, grid: hrrr.ModelGrid, made: str, say) -> dict:
    """Writes the folder of one hour. Returns the index that lists it."""
    moment = stamp(when)
    grids = stored_grids(*hrrr.on_the_box(hour, grid))
    description = describe(grids, moment, made, hour)
    folder = index_file.folder_for(index, LAYER, moment)
    target = out / folder
    target.mkdir(parents=True, exist_ok=True)
    packed = box_grid.compress(box_grid.pack_many(grids))
    (target / "grid.bin").write_bytes(packed)
    (target / "snapshot.json").write_text(json.dumps(description, indent=1) + "\n")
    entry = {"for": moment, "made": made, "newestInput": moment, "folder": folder}
    gust = description["grids"][2]["greatest"]
    say(f"  {folder}: {len(packed):,} bytes, strongest gust {gust * UNIT_SIZE:.1f} m/s")
    return index_file.with_snapshot(index, LAYER, UNIT, entry)


def make_hours(
    out: Path, index: dict, now: datetime, read_hour: ReadHour, say=print, look_back: int = LOOK_BACK_HOURS
) -> tuple[dict, int]:
    """Makes every hour of the last `look_back` that the index lacks. Returns the new index and how many were made.

    The index it returns no longer lists hours more than 30 days old, if
    any hour was made. With none made it is the index it was given.
    """
    made_hours, lacking, grid = 0, [], None
    new = index
    for when in hours_to_look_at(now, look_back):
        if index_file.has(new, LAYER, stamp(when)):
            continue
        try:
            hour = read_hour(when)
            if hour is None:
                lacking.append(when)
                continue
            if grid is None or grid.keys != hour.keys:
                grid = hrrr.ModelGrid(hour.keys)
            if made_hours == 0:
                say("wind:")
            new = make_hour(out, new, when, hour, grid, stamp(now.replace(microsecond=0)), say)
            made_hours += 1
        # Whatever the source did, the run goes on to the next hour: a gap is a gap.
        except Exception as error:
            say(f"wind {stamp(when)}: could not be made ({type(error).__name__}: {error}). Left as a gap for the next run.")
    if lacking:
        say(
            f"wind: the archive does not hold {len(lacking)} of the hours looked at yet, "
            f"from {stamp(lacking[0])} to {stamp(lacking[-1])}. Left for the next run."
        )
    if not made_hours:
        return index, 0
    return index_file.without_older(new, LAYER, oldest_listed(now)), made_hours
