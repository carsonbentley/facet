"""Reads an hour of the HRRR model's wind and puts it on the snapshot grid (ADR 029).

HRRR is NOAA's hourly weather model for the lower 48 states, on cells 3 km
wide. Every run is kept in a public archive. The analysis of an hour's run
is one GRIB file of about 150 MB, in the archive 50 to 55 minutes after the
hour, with a small text index beside it that says where each field starts.
Three fields are wanted, about 6 MB: the wind 10 m above the ground, in two
parts, and the gust at the surface. They are fetched by their byte ranges.

The model gives wind along its own grid: a cone touching a round Earth at
38.5 north, whose north is about 8 degrees from the terrain grid's north
over the box. The wind is turned onto the terrain's grid here, so that "to
the north" means up the terrain's grid like everything else (ADR 009).

Reading a field needs ecCodes, ECMWF's GRIB library: the gust is packed in a
way only a full GRIB reader undoes. It is imported where it is used, so the
rest of this file, and its tests, run without it.
"""

from __future__ import annotations

import http.client
import math
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime
from typing import Callable

import numpy as np

import snapshot_grid as box_grid

URL = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{when:%Y%m%d}/conus/hrrr.t{when:%H}z.wrfsfcf00.grib2"
# How the archive asks to be named.
CITATION = (
    "NOAA High-Resolution Rapid Refresh (HRRR) Model, from the NOAA Open Data Dissemination archive at "
    "https://registry.opendata.aws/noaa-hrrr-pds"
)
USER_AGENT = "facet-conditions"
TRIES = 4
TIMEOUT_SECONDS = 60

# The lines of a file's index that are wanted, and what each is called here.
FIELDS = {
    "UGRD:10 m above ground": "u",
    "VGRD:10 m above ground": "v",
    "GUST:surface": "gust",
}
# The model's Earth is a ball of this radius, in metres.
EARTH_RADIUS = 6_371_229.0

# Fetches the body at an address, or a byte range of it. None if the server
# says it is not there. Anything else raises OSError.
Get = Callable[[str, "tuple[int, int] | None"], "bytes | None"]


@dataclass
class Hour:
    """An hour of the model's wind, as the model has it: rows from the south, wind along its own grid."""

    u: np.ndarray
    v: np.ndarray
    gust: np.ndarray
    # What says where the model's grid is, by ecCodes' names for it.
    keys: dict
    url: str
    fetched_bytes: int = 0


def url_of(when: datetime) -> str:
    return URL.format(when=when)


def get(url: str, span: tuple[int, int] | None = None) -> bytes | None:
    """The body at an address, or the bytes first to last of it. Asks again after a failure, a little later each time."""
    headers = {"User-Agent": USER_AGENT}
    if span is not None:
        headers["Range"] = f"bytes={span[0]}-{span[1] if span[1] >= 0 else ''}"
    for attempt in range(TRIES):
        if attempt:
            time.sleep(2.0 * attempt)
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=TIMEOUT_SECONDS) as answer:
                return answer.read()
        except urllib.error.HTTPError as error:
            if error.code in (403, 404):
                return None
            failure: Exception = error
        # The archive sometimes hangs up in the middle of a body.
        except (OSError, http.client.HTTPException) as error:
            failure = error
    raise OSError(f"{url}: {failure}")


def ranges(index: str) -> dict[str, tuple[int, int]]:
    """Where each wanted field lies in the file: its name here to (first byte, last byte).

    A line of the index reads `10:6103415:d=2026122318:UGRD:10 m above ground:anl:`.
    A field ends where the next one starts. A last byte of -1 means the end of the file.
    """
    lines = [line.split(":") for line in index.strip().splitlines()]
    found = {}
    for here, after in zip(lines, lines[1:] + [None]):
        if len(here) < 6:
            raise ValueError("not the index of a GRIB file")
        name = FIELDS.get(f"{here[3]}:{here[4]}")
        # The 10 m wind is in the file twice: at the hour, and the strongest
        # of the hour before. `anl` marks the one at the hour.
        if name and here[5] == "anl":
            found[name] = (int(here[1]), int(after[1]) - 1 if after else -1)
    missing = sorted(set(FIELDS.values()) - set(found))
    if missing:
        raise ValueError(f"the model's index has no {', '.join(missing)}")
    return found


GRID_KEYS = (
    "gridType",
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
)


def decode(message: bytes) -> tuple[np.ndarray, dict]:
    """One GRIB message as rows by columns, with what says where its grid is."""
    import eccodes

    handle = eccodes.codes_new_from_message(message)
    try:
        keys = {key: eccodes.codes_get(handle, key) for key in GRID_KEYS}
        values = eccodes.codes_get_values(handle).reshape(keys["Ny"], keys["Nx"])
    finally:
        eccodes.codes_release(handle)
    return values, keys


def read_hour(when: datetime, get: Get = get, decode=decode) -> Hour | None:
    """The model's wind at `when`, a whole hour in UTC. None if that hour is not in the archive yet."""
    url = url_of(when)
    index = get(url + ".idx", None)
    if index is None:
        return None
    fields, fetched, keys = {}, 0, None
    for name, span in ranges(index.decode("ascii", "replace")).items():
        message = get(url, span)
        if message is None:
            return None
        fetched += len(message)
        fields[name], field_keys = decode(message)
        if keys is None:
            keys = field_keys
        elif any(field_keys[k] != keys[k] for k in GRID_KEYS if k != "uvRelativeToGrid"):
            raise ValueError("the hour's fields are not on one grid")
        if name != "gust" and not field_keys["uvRelativeToGrid"]:
            raise ValueError("the model's wind is not along its own grid, which this reader expects")
    return Hour(fields["u"], fields["v"], fields["gust"], keys, url, fetched)


class ModelGrid:
    """Where the snapshot grid's samples lie in the model's grid, and which way its north points there.

    The model's map is a Lambert conformal cone on a round Earth. Its
    formulas are short enough to write out, so the job needs no map library.
    """

    def __init__(self, keys: dict):
        if keys["gridType"] != "lambert" or not keys["jScansPositively"]:
            raise ValueError("not the grid this reader knows: a Lambert cone with rows from the south")
        self.keys = dict(keys)
        first, second = math.radians(keys["Latin1InDegrees"]), math.radians(keys["Latin2InDegrees"])
        if abs(first - second) < 1e-12:
            self.n = math.sin(first)
        else:
            self.n = math.log(math.cos(first) / math.cos(second)) / math.log(
                math.tan(math.pi / 4 + second / 2) / math.tan(math.pi / 4 + first / 2)
            )
        self.f = math.cos(first) * math.tan(math.pi / 4 + first / 2) ** self.n / self.n
        self.rho0 = self._rho(math.radians(keys["LaDInDegrees"]))
        self.x0, self.y0 = self.project(
            keys["longitudeOfFirstGridPointInDegrees"], keys["latitudeOfFirstGridPointInDegrees"]
        )
        east, north = box_grid.samples()
        self.row, self.column = self.position(*box_grid.to_lonlat(east, north))
        if (
            self.row.min() < 0
            or self.column.min() < 0
            or self.row.max() > keys["Ny"] - 1
            or self.column.max() > keys["Nx"] - 1
        ):
            raise ValueError("the box is not inside the model's grid")
        # The terrain grid's north as a direction on the model's map. Both
        # maps keep angles true, so its east is that turned a quarter.
        x1, y1 = self.project(*box_grid.to_lonlat(east, north))
        x2, y2 = self.project(*box_grid.to_lonlat(east, north + 1000.0))
        length = np.hypot(x2 - x1, y2 - y1)
        self.north_x, self.north_y = (x2 - x1) / length, (y2 - y1) / length

    def _rho(self, latitude):
        return EARTH_RADIUS * self.f / np.tan(math.pi / 4 + latitude / 2) ** self.n

    def project(self, longitude, latitude):
        """Degrees to metres on the model's map."""
        # The model counts longitude eastward from 0 to 360. Either way round, the turn is the same.
        turn = self.n * np.radians((np.asarray(longitude, dtype=np.float64) - self.keys["LoVInDegrees"] + 180) % 360 - 180)
        rho = self._rho(np.radians(np.asarray(latitude, dtype=np.float64)))
        return rho * np.sin(turn), self.rho0 - rho * np.cos(turn)

    def position(self, longitude, latitude):
        """Fractional (row, column) in the model's grid of places given in degrees."""
        x, y = self.project(longitude, latitude)
        return (y - self.y0) / self.keys["DyInMetres"], (x - self.x0) / self.keys["DxInMetres"]

    def blend(self, field: np.ndarray) -> np.ndarray:
        """A field of the model read at every sample, between the four cell centres around it."""
        row0 = np.minimum(np.floor(self.row).astype(int), field.shape[0] - 2)
        column0 = np.minimum(np.floor(self.column).astype(int), field.shape[1] - 2)
        fr, fc = self.row - row0, self.column - column0
        return (
            field[row0, column0] * (1 - fr) * (1 - fc)
            + field[row0, column0 + 1] * (1 - fr) * fc
            + field[row0 + 1, column0] * fr * (1 - fc)
            + field[row0 + 1, column0 + 1] * fr * fc
        )

    def turn(self, u: np.ndarray, v: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Wind along the model's grid, at the samples, as wind along the terrain's grid: (to the east, to the north)."""
        return u * self.north_y - v * self.north_x, u * self.north_x + v * self.north_y


def on_the_box(hour: Hour, grid: ModelGrid | None = None) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """An hour's wind on the snapshot grid, in metres a second: (to the east, to the north, gust)."""
    grid = grid or ModelGrid(hour.keys)
    east, north = grid.turn(grid.blend(hour.u), grid.blend(hour.v))
    return east, north, grid.blend(hour.gust)
