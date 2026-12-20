"""Reads a day of SNODAS and puts it on the snapshot grid (ADR 006).

SNODAS is the National Weather Service's daily snow grid for the lower 48
states, kept by the National Snow and Ice Data Center as data set G02158.
A day is one tar of about 17 MB, posted around 14:00 UTC for 06:00 UTC that
morning. Inside is a pair of gzipped files for each product: a text header
and 3,351 rows by 6,935 columns of big-endian 16-bit numbers, each cell 30
seconds of arc on a side.
"""

from __future__ import annotations

import gzip
import re
import tarfile
from datetime import date, datetime, timezone
from pathlib import Path

import numpy as np

URL = "https://noaadata.apps.nsidc.org/NOAA/G02158/masked/{day:%Y}/{day:%m_%b}/SNODAS_{day:%Y%m%d}.tar"
# How the data center asks for the data to be cited.
CITATION = (
    "National Operational Hydrologic Remote Sensing Center. 2004. Snow Data Assimilation System "
    "(SNODAS) Data Products at NSIDC, Version 1. Boulder, Colorado USA. NSIDC: National Snow and "
    "Ice Data Center. https://doi.org/10.7265/N5TB14TC"
)
# The hour of the day a SNODAS grid is for, in UTC.
HOUR = 6

# The layers made from a day: the product's code in a file's name, and what
# one stored unit is worth. The numbers are SNODAS's own, so nothing is
# rounded twice. A layer's name fixes its unit (ADR 028).
LAYERS = {
    "snow-depth": {"code": "1036tS__", "unit": "mm of snow", "unitSize": 1.0},
    "snow-water": {"code": "1034tS__", "unit": "mm of water", "unitSize": 1.0},
    "new-snow": {"code": "1025SlL01", "unit": "mm of water fallen as snow in 24 hours", "unitSize": 0.1},
}
SOURCE_NO_VALUE = -9999


class NotSnodas(ValueError):
    """The file is not a SNODAS day, or lacks a product."""


def url_of(day: date) -> str:
    return URL.format(day=day)


def read_product(tar_path: Path, code: str) -> tuple[np.ndarray, dict]:
    """One product of a day as (grid, header). The grid's row 0 is the north edge."""
    try:
        with tarfile.open(tar_path) as tar:
            names = [name for name in tar.getnames() if code in name]
            text = next((name for name in names if name.endswith(".txt.gz")), None)
            data = next((name for name in names if name.endswith(".dat.gz")), None)
            if text is None or data is None:
                raise NotSnodas(f"{tar_path.name} has no product {code}")
            header_text = gzip.decompress(tar.extractfile(text).read()).decode("ascii", "replace")
            raw = gzip.decompress(tar.extractfile(data).read())
    except (tarfile.TarError, OSError, EOFError) as error:
        raise NotSnodas(f"{tar_path.name} cannot be read: {error}") from error
    header = dict(re.findall(r"^(.+?):\s*(.*?)\s*$", header_text, re.M))
    rows, columns = int(header["Number of rows"]), int(header["Number of columns"])
    if len(raw) != 2 * rows * columns:
        raise NotSnodas(f"{data} is {len(raw):,} bytes, not {rows} rows of {columns}")
    return np.frombuffer(raw, dtype=">i2").reshape(rows, columns), header


def time_of(header: dict) -> datetime:
    """The moment a product is for: the end of the time its header gives."""
    return datetime(
        *(int(header[f"Stop {part}"]) for part in ("year", "month", "day", "hour", "minute")),
        tzinfo=timezone.utc,
    )


def position(header: dict, longitude, latitude) -> tuple[np.ndarray, np.ndarray]:
    """Where a place is in the source grid, as fractional (row, column) counted from cell centres."""
    west = float(header["Minimum x-axis coordinate"])
    north = float(header["Maximum y-axis coordinate"])
    dx, dy = float(header["X-axis resolution"]), float(header["Y-axis resolution"])
    return (north - np.asarray(latitude)) / dy - 0.5, (np.asarray(longitude) - west) / dx - 0.5


def blend(grid: np.ndarray, row: np.ndarray, column: np.ndarray) -> np.ndarray:
    """Values blended between the four cell centres around each place.

    A cell with no value takes no part, and the others share its weight.
    A place with no valued cell around it has no value (NaN).
    """
    r0, c0 = np.floor(row).astype(int), np.floor(column).astype(int)
    fr, fc = row - r0, column - c0
    total = np.zeros(row.shape)
    weight = np.zeros(row.shape)
    for dr, dc, w in ((0, 0, (1 - fr) * (1 - fc)), (0, 1, (1 - fr) * fc), (1, 0, fr * (1 - fc)), (1, 1, fr * fc)):
        value = grid[r0 + dr, c0 + dc].astype(float)
        valued = value != SOURCE_NO_VALUE
        total += np.where(valued, value * w, 0)
        weight += np.where(valued, w, 0)
    return np.where(weight > 1e-9, total / np.maximum(weight, 1e-9), np.nan)


def cell_at(grid: np.ndarray, header: dict, longitude: float, latitude: float) -> int | None:
    """The value of the one cell a place stands in, or None if that cell has none."""
    row, column = position(header, longitude, latitude)
    value = int(grid[int(np.rint(row)), int(np.rint(column))])
    return None if value == SOURCE_NO_VALUE else value
