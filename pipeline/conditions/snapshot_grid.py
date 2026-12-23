"""The grid of a conditions snapshot, and the file that holds one (ADR 028).

A snapshot is one small grid over the whole box: samples on the box's edges
and every 500 m between, in UTM zone 12 north (ADR 009). 97 columns from
west to east and 247 rows from north to south.

`grid.bin` is eight bytes of header and then the samples:

    bytes 0-3   the ASCII letters FCG1
    bytes 4-5   columns: uint16, little-endian
    bytes 6-7   rows: uint16, little-endian

Each sample is a whole number from 0 to 65,534, and 65,535 means no value.
The samples are packed as a terrain tile's are (pipeline/pyramid/codec.py):
each less its west and north neighbours plus the north-west one, the sign
folded, all the low bytes and then all the high bytes. The file is then
compressed with brotli and served with Content-Encoding: br.

A layer with more than one number at a sample, such as wind (ADR 029), has
a `grid.bin` of the second version. Ten bytes of header:

    bytes 0-3   the ASCII letters FCG2
    bytes 4-5   columns: uint16, little-endian
    bytes 6-7   rows: uint16, little-endian
    bytes 8-9   grids: uint16, little-endian

and then each grid in turn, packed exactly as the one grid of an FCG1 file.
"""

from __future__ import annotations

import struct

import numpy as np

# The Wasatch box in UTM 12N (pipeline/sources/wasatch.json).
BOX_WEST, BOX_EAST = 418_000, 466_000
BOX_SOUTH, BOX_NORTH = 4_465_000, 4_588_000
SPACING = 500
CRS = "EPSG:26912"

MAGIC = b"FCG1"
HEADER = struct.Struct("<4sHH")
MAGIC_MANY = b"FCG2"
HEADER_MANY = struct.Struct("<4sHHH")
NO_VALUE = 0xFFFF
MOST = 0xFFFE

# NAD83's ellipsoid (GRS 80) and UTM zone 12, as in pipeline/resorts/resort_core.py.
A = 6378137.0
F = 1 / 298.257222101
K0 = 0.9996
CENTRAL_MERIDIAN = -111.0
FALSE_EASTING = 500000.0


def samples() -> tuple[np.ndarray, np.ndarray]:
    """Easting and northing of every sample, as two arrays of rows by columns. Row 0 is the north edge."""
    east = np.arange(BOX_WEST, BOX_EAST + 1, SPACING, dtype=np.float64)
    north = np.arange(BOX_NORTH, BOX_SOUTH - 1, -SPACING, dtype=np.float64)
    return np.meshgrid(east, north)


def to_lonlat(easting, northing) -> tuple[np.ndarray, np.ndarray]:
    """Places on the grid as longitude and latitude in degrees.

    Krüger's series the other way round, to the third power of the third
    flattening: good to well under a millimeter inside the zone. SNODAS
    counts its degrees on WGS 84 and the grid is on NAD 83. Here the two
    are about a meter apart, and a SNODAS cell is 700 m wide.
    """
    n = F / (2 - F)
    a = A / (1 + n) * (1 + n**2 / 4 + n**4 / 64)
    beta = (
        n / 2 - 2 * n**2 / 3 + 37 * n**3 / 96,
        n**2 / 48 + n**3 / 15,
        17 * n**3 / 480,
    )
    delta = (
        2 * n - 2 * n**2 / 3 - 2 * n**3,
        7 * n**2 / 3 - 8 * n**3 / 5,
        56 * n**3 / 15,
    )
    xi = np.asarray(northing, dtype=np.float64) / (K0 * a)
    eta = (np.asarray(easting, dtype=np.float64) - FALSE_EASTING) / (K0 * a)
    xi_p, eta_p = xi.copy(), eta.copy()
    for j, term in enumerate(beta, start=1):
        xi_p -= term * np.sin(2 * j * xi) * np.cosh(2 * j * eta)
        eta_p -= term * np.cos(2 * j * xi) * np.sinh(2 * j * eta)
    chi = np.arcsin(np.sin(xi_p) / np.cosh(eta_p))
    latitude = chi.copy()
    for j, term in enumerate(delta, start=1):
        latitude += term * np.sin(2 * j * chi)
    longitude = CENTRAL_MERIDIAN + np.degrees(np.arctan2(np.sinh(eta_p), np.cos(xi_p)))
    return longitude, np.degrees(latitude)


def to_stored(values: np.ndarray) -> np.ndarray:
    """Blended values as the whole numbers a snapshot holds. NaN becomes no value."""
    known = np.isfinite(values)
    if known.any() and (values[known].min() < -0.5 or values[known].max() > MOST + 0.49):
        raise ValueError("a snapshot holds whole numbers from 0 to 65,534")
    stored = np.full(values.shape, NO_VALUE, dtype=np.uint16)
    stored[known] = np.rint(values[known]).astype(np.uint16)
    return stored


def _planes(stored: np.ndarray) -> bytes:
    """One grid's samples as its low bytes and then its high bytes, with no header."""
    if stored.ndim != 2 or stored.dtype != np.uint16:
        raise ValueError("a snapshot is rows by columns of uint16")
    # Predict: value - west - north + north-west, a neighbour outside the
    # grid counting as zero. A difference along rows, then along columns.
    residual = np.diff(np.diff(stored.astype(np.int64), axis=1, prepend=0), axis=0, prepend=0)
    # Fold: read the 16-bit pattern as signed, then interleave the signs.
    signed = (residual & 0xFFFF).astype(np.uint16).astype(np.int16).astype(np.int64)
    folded = ((signed << 1) ^ (signed >> 15)) & 0xFFFF
    return (folded & 0xFF).astype(np.uint8).tobytes() + (folded >> 8).astype(np.uint8).tobytes()


def _from_planes(planes: np.ndarray, columns: int, rows: int) -> np.ndarray:
    count = columns * rows
    folded = planes[:count].astype(np.uint16) | (planes[count:].astype(np.uint16) << 8)
    residual = (folded >> 1) ^ (-(folded & 1).astype(np.int16)).astype(np.uint16)
    residual = residual.reshape(rows, columns)
    return np.cumsum(np.cumsum(residual, axis=1, dtype=np.uint16), axis=0, dtype=np.uint16)


def pack(stored: np.ndarray) -> bytes:
    """A grid of stored numbers as the bytes of grid.bin, before brotli."""
    planes = _planes(stored)
    rows, columns = stored.shape
    return HEADER.pack(MAGIC, columns, rows) + planes


def unpack(data: bytes) -> np.ndarray:
    """The stored numbers of a grid.bin that has been through brotli's decoder."""
    magic, columns, rows = HEADER.unpack_from(data)
    if magic != MAGIC:
        raise ValueError("not an FCG1 conditions grid")
    if len(data) != HEADER.size + 2 * columns * rows:
        raise ValueError("the grid's length does not match its header")
    return _from_planes(np.frombuffer(data, dtype=np.uint8, offset=HEADER.size), columns, rows)


def pack_many(grids: list[np.ndarray]) -> bytes:
    """Several grids of one shape as the bytes of an FCG2 grid.bin, before brotli."""
    if not grids or any(grid.shape != grids[0].shape for grid in grids):
        raise ValueError("an FCG2 file holds one or more grids of one shape")
    planes = [_planes(grid) for grid in grids]
    rows, columns = grids[0].shape
    return HEADER_MANY.pack(MAGIC_MANY, columns, rows, len(grids)) + b"".join(planes)


def unpack_many(data: bytes) -> list[np.ndarray]:
    """The grids of an FCG2 grid.bin that has been through brotli's decoder, in the file's order."""
    magic, columns, rows, grids = HEADER_MANY.unpack_from(data)
    if magic != MAGIC_MANY:
        raise ValueError("not an FCG2 conditions grid")
    each = 2 * columns * rows
    if grids < 1 or len(data) != HEADER_MANY.size + grids * each:
        raise ValueError("the file's length does not match its header")
    planes = np.frombuffer(data, dtype=np.uint8, offset=HEADER_MANY.size)
    return [_from_planes(planes[g * each : (g + 1) * each], columns, rows) for g in range(grids)]


def compress(packed: bytes) -> bytes:
    """Brotli at its highest setting. The same bytes in give the same bytes out."""
    import brotli

    return brotli.compress(packed, quality=11)
