"""A stand-in SNODAS day for the tests: the real file's layout over a small window of the country."""

from __future__ import annotations

import gzip
import io
import tarfile
from datetime import date
from pathlib import Path

import numpy as np

# A window that holds the Wasatch box with room to spare.
WEST, NORTH = -112.2, 41.6
STEP = 1 / 120
COLUMNS, ROWS = 120, 180

HEADER = """Format version: NOHRSC GIS/RS raster file v1.1
Number of columns: {columns}
Number of rows: {rows}
X-axis resolution: {step}
Y-axis resolution: {step}
Minimum x-axis coordinate: {west}
Maximum y-axis coordinate: {north}
No data value: -9999.00000000000
Stop year: {day.year}
Stop month: {day.month}
Stop day: {day.day}
Stop hour: 6
Stop minute: 0
Stop second: 0
"""

CODES = {"1036tS__": "us_ssmv11036tS__T0001", "1034tS__": "us_ssmv11034tS__T0001", "1025SlL01": "us_ssmv01025SlL01T0024"}


def write(path: Path, day: date, grids: dict[str, np.ndarray]) -> Path:
    """Writes a tar holding one product for each code in `grids` (rows from the north)."""
    with tarfile.open(path, "w") as tar:
        for code, values in grids.items():
            rows, columns = values.shape
            header = HEADER.format(columns=columns, rows=rows, step=STEP, west=WEST, north=NORTH, day=day)
            stem = f"{CODES[code]}TTNATS{day:%Y%m%d}05HP001"
            for name, body in ((f"{stem}.txt.gz", header.encode()), (f"{stem}.dat.gz", values.astype(">i2").tobytes())):
                packed = gzip.compress(body)
                info = tarfile.TarInfo(name)
                info.size = len(packed)
                tar.addfile(info, io.BytesIO(packed))
    return path


def flat(value: int) -> np.ndarray:
    return np.full((ROWS, COLUMNS), value, dtype=np.int16)


def day_of(path: Path, day: date, depth: int = 500, water: int = 120, new: int = 30) -> Path:
    return write(path, day, {"1036tS__": flat(depth), "1034tS__": flat(water), "1025SlL01": flat(new)})
