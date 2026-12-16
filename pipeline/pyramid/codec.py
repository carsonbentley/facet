"""The terrain tile format of ADR 010: encode and decode one tile.

A tile is a square of heights, 513 samples a side in the published pyramid.
The file is a 16-byte header and then the packed heights:

    bytes 0-3    the ASCII letters FHT1
    bytes 4-7    base: float32, little-endian, meters, a whole number at or
                 below the tile's lowest height
    bytes 8-11   step: float32, little-endian, meters per stored unit
    bytes 12-13  samples a side: uint16, little-endian
    bytes 14-15  zero

Packing: round each height to whole steps above the base (0 to 65,534, with
65,535 meaning "no data"); replace each value by value - west - north +
north-west, wrapping at 65,536; fold the sign so small values of either
sign are small numbers; write all the low bytes, then all the high bytes.

This module does no compression. The pipeline compresses the result with
brotli and the storage host serves it with Content-Encoding: br, so the
browser hands page code exactly the bytes this module writes.
"""

from __future__ import annotations

import struct

import numpy as np

MAGIC = b"FHT1"
HEADER = struct.Struct("<4sffHH")
NO_DATA = 0xFFFF
MAX_STORED = 0xFFFE


class ReliefTooLarge(ValueError):
    """A tile spans more height than 16 bits hold at its step."""


def encode_tile(heights: np.ndarray, step: float) -> bytes:
    """Packs a square of heights in meters. NaN marks samples with no data."""
    if heights.ndim != 2 or heights.shape[0] != heights.shape[1]:
        raise ValueError("a tile is square")
    size = heights.shape[0]
    has_data = np.isfinite(heights)
    if not has_data.any():
        raise ValueError("a tile with no data is not written")

    base = float(np.floor(heights[has_data].min()))
    stored = np.full(heights.shape, NO_DATA, dtype=np.int64)
    stored[has_data] = np.rint((heights[has_data].astype(np.float64) - base) / step)
    highest = int(stored[has_data].max())
    if highest > MAX_STORED:
        raise ReliefTooLarge(
            f"the tile spans {highest * step:.1f} m, more than the"
            f" {MAX_STORED * step:.0f} m that fit at a {step} m step"
        )

    # Predict: value - west - north + north-west, a neighbor outside the tile
    # counting as zero. That is a difference along rows, then along columns.
    residual = np.diff(np.diff(stored, axis=1, prepend=0), axis=0, prepend=0)
    # Fold: read the 16-bit pattern as signed, then interleave the signs.
    signed = (residual & 0xFFFF).astype(np.uint16).astype(np.int16).astype(np.int64)
    folded = ((signed << 1) ^ (signed >> 15)) & 0xFFFF
    # Split: all the low bytes, then all the high bytes.
    low = (folded & 0xFF).astype(np.uint8).tobytes()
    high = (folded >> 8).astype(np.uint8).tobytes()
    return HEADER.pack(MAGIC, base, step, size, 0) + low + high


def read_header(data: bytes) -> tuple[float, float, int]:
    """Returns a tile's base, step and samples a side."""
    magic, base, step, size, reserved = HEADER.unpack_from(data)
    if magic != MAGIC or reserved != 0:
        raise ValueError("not an FHT1 terrain tile")
    if len(data) != HEADER.size + 2 * size * size:
        raise ValueError("the tile's length does not match its header")
    return base, step, size


def decode_stored(data: bytes) -> np.ndarray:
    """The whole steps a tile holds, as uint16, with NO_DATA where there is none."""
    _, _, size = read_header(data)
    count = size * size
    planes = np.frombuffer(data, dtype=np.uint8, offset=HEADER.size)
    folded = planes[:count].astype(np.uint16) | (planes[count:].astype(np.uint16) << 8)
    residual = (folded >> 1) ^ (-(folded & 1).astype(np.int16)).astype(np.uint16)
    residual = residual.reshape(size, size)
    # Undo the predictor: a running sum along each row, then down each column.
    return np.cumsum(np.cumsum(residual, axis=1, dtype=np.uint16), axis=0, dtype=np.uint16)


def decode_tile(data: bytes) -> np.ndarray:
    """Heights in meters as float32, NaN where the tile has no data."""
    base, step, _ = read_header(data)
    stored = decode_stored(data)
    # The header holds the step as a float32. Widening it gives the same
    # float64 on every machine, so every decoder computes the same heights.
    heights = (base + stored.astype(np.float64) * float(step)).astype(np.float32)
    heights[stored == NO_DATA] = np.nan
    return heights
