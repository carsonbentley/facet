"""The horizon file of ADR 015: encode and decode one tile's skylines.

A file holds, for a square grid of places on one terrain tile, how high the
skyline stands in each of a set of directions. It is a 20-byte header and
then one byte for each direction at each place:

    bytes 0-3    the ASCII letters FHZ1
    bytes 4-5    places a side: uint16, little-endian
    byte  6      directions: uint8
    byte  7      zero
    bytes 8-11   the first direction: float32, little-endian, degrees
                 clockwise from grid north
    bytes 12-15  degrees from one direction to the next: float32
    bytes 16-19  degrees of skyline per stored unit: float32

The bytes come a direction at a time. Within a direction they run as a
terrain tile does: rows from north to south, and each row from west to east.
A byte is the skyline's height above level in stored units, 0 for level or
below, and 255 for anything at or above 255 units.

Packing: replace each value by value - west, the place before it in its
row, a place outside the tile counting as zero; replace each of those by
its difference from the same place in the direction before, the first
direction keeping its own; wrap at 256; fold the sign so small values of
either sign are small numbers. A skyline changes slowly from one place to
the next and from one direction to the next, so most of what is left is
near zero.

This module does no compression. The bake compresses the result with
brotli and the storage host serves it with Content-Encoding: br, so the
browser hands page code exactly the bytes this module writes.
"""

from __future__ import annotations

import struct

import numpy as np

MAGIC = b"FHZ1"
HEADER = struct.Struct("<4sHBBfff")


def encode(skylines: np.ndarray, first_bearing: float, bearing_step: float, angle_step: float) -> bytes:
    """Packs skylines given as uint8 [direction, row, column]."""
    if skylines.dtype != np.uint8 or skylines.ndim != 3 or skylines.shape[1] != skylines.shape[2]:
        raise ValueError("skylines are bytes for each direction over a square of places")
    directions, places, _ = skylines.shape
    if directions > 255:
        raise ValueError("a file holds at most 255 directions")
    values = skylines.astype(np.int16)
    from_west = np.diff(values, axis=2, prepend=0)
    residual = np.diff(from_west, axis=0, prepend=0)
    # Wrap to eight bits read as signed, then interleave the signs.
    signed = residual.astype(np.int8).astype(np.int16)
    folded = ((signed << 1) ^ (signed >> 7)) & 0xFF
    header = HEADER.pack(MAGIC, places, directions, 0, first_bearing, bearing_step, angle_step)
    return header + folded.astype(np.uint8).tobytes()


def read_header(data: bytes) -> dict:
    magic, places, directions, reserved, first_bearing, bearing_step, angle_step = HEADER.unpack_from(data)
    if magic != MAGIC or reserved != 0:
        raise ValueError("not an FHZ1 horizon file")
    if len(data) != HEADER.size + directions * places * places:
        raise ValueError("the file's length does not match its header")
    return {
        "places": places,
        "directions": directions,
        "firstBearing": first_bearing,
        "bearingStep": bearing_step,
        "angleStep": angle_step,
    }


def decode(data: bytes) -> np.ndarray:
    """The stored skylines as uint8 [direction, row, column]."""
    header = read_header(data)
    shape = (header["directions"], header["places"], header["places"])
    folded = np.frombuffer(data, dtype=np.uint8, offset=HEADER.size).reshape(shape)
    residual = (folded >> 1) ^ (-(folded & 1).astype(np.int8)).astype(np.uint8)
    # Undo the two differences: a running sum through the directions, then
    # along each row. Sums of bytes wrap at 256, as the differences did.
    from_west = np.cumsum(residual, axis=0, dtype=np.uint8)
    return np.cumsum(from_west, axis=2, dtype=np.uint8)


def degrees(data: bytes) -> np.ndarray:
    """The skylines in degrees above level, as float32 [direction, row, column]."""
    return decode(data).astype(np.float32) * np.float32(read_header(data)["angleStep"])
