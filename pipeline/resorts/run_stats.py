"""What the terrain says about a run: its fall, how steep it is and which way it faces.

A run from OpenStreetMap is a line on the map. This module walks the line
over the ground and measures it, whole and in pieces of about 100 m. The
ground is any function from a place to a height, so nothing here reads a
file: `terrain.py` supplies the heights of the published tiles, and the
tests supply slopes whose answers are known.

Two steepnesses are kept, because they answer different questions:

    pitch   how steeply the line itself goes down: its fall over its length.
            What a skier following the line feels.
    slope   how steep the ground under the line is, whichever way it tips.
            What the snow lies on. A cat track across a steep face has a
            gentle pitch and a steep slope.

Standard library only.
"""

from __future__ import annotations

import math
from collections.abc import Callable

Point = tuple[float, float]
# The height of the ground at a place, or None where there is none.
Ground = Callable[[float, float], float | None]

# Meters between the places a line is measured at.
STEP = 10.0
# Meters of a run in one piece. A run is cut into equal pieces of about this.
PIECE = 100.0
# Meters either side of a place that its slope is measured across.
SPAN = 4.0
# A line with less than this share of its places on known ground is not measured.
ENOUGH = 0.8
# Ground flatter than this, in degrees, faces no way in particular.
FLAT = 5.0
SECTORS = ("N", "NE", "E", "SE", "S", "SW", "W", "NW")


def walk(line: list[Point], step: float = STEP) -> list[tuple[float, float, float]]:
    """Places along a line, evenly spaced, each with its distance from the start.

    The spacing is the largest that is no more than `step` and divides the
    line's length, so the first place is the start and the last is the end.
    """
    lengths = [math.dist(a, b) for a, b in zip(line, line[1:])]
    total = sum(lengths)
    if total == 0:
        return []
    count = max(1, math.ceil(total / step))
    places = []
    piece = 0
    before = 0.0
    for index in range(count + 1):
        distance = total * index / count
        while piece < len(lengths) - 1 and distance > before + lengths[piece]:
            before += lengths[piece]
            piece += 1
        share = 0.0 if lengths[piece] == 0 else min(1.0, (distance - before) / lengths[piece])
        (ax, ay), (bx, by) = line[piece], line[piece + 1]
        places.append((ax + share * (bx - ax), ay + share * (by - ay), distance))
    return places


def tilt(ground: Ground, x: float, y: float, span: float = SPAN) -> tuple[float, float] | None:
    """How fast the ground rises toward the east and toward the north, in meters per meter."""
    around = [ground(x + span, y), ground(x - span, y), ground(x, y + span), ground(x, y - span)]
    if any(height is None for height in around):
        return None
    east, west, north, south = around
    return (east - west) / (2 * span), (north - south) / (2 * span)


def facing(east: float, north: float) -> float:
    """The compass bearing the ground faces, in degrees: the way water would run off it."""
    return math.degrees(math.atan2(-east, -north)) % 360


def sector_of(bearing: float) -> str:
    return SECTORS[round(bearing / 45) % 8]


def middle(values: list[float]) -> float:
    ordered = sorted(values)
    half = len(ordered) // 2
    return ordered[half] if len(ordered) % 2 else (ordered[half - 1] + ordered[half]) / 2


def measure(places: list[tuple[float, float, float]], ground: Ground) -> dict | None:
    """What the ground says about a stretch of line, given as places along it in order.

    None if too few of the places are on known ground to say.
    """
    heights = [ground(x, y) for x, y, _ in places]
    known = [height for height in heights if height is not None]
    if len(places) < 2 or len(known) < ENOUGH * len(places) or len(known) < 2:
        return None
    length = places[-1][2] - places[0][2]
    fall = known[0] - known[-1]
    tilts = [found for x, y, _ in places if (found := tilt(ground, x, y)) is not None]
    stats = {
        "length": round(length),
        "top": round(max(known)),
        "bottom": round(min(known)),
        # Down is positive: a stretch that climbs has a negative fall.
        "fall": round(fall),
        "pitch": round(math.degrees(math.atan2(fall, length)), 1) if length > 0 else 0.0,
    }
    if not tilts:
        return stats
    slopes = [math.degrees(math.atan(math.hypot(east, north))) for east, north in tilts]
    stats["slope"] = round(middle(slopes), 1)
    # The steepest tenth of the stretch starts here: one rough sample does not set it.
    stats["steepest"] = round(sorted(slopes)[min(len(slopes) - 1, int(0.9 * len(slopes)))], 1)
    # The way the stretch faces, with each place counting by how steep it is,
    # so the flat spots of a run do not turn it.
    east = sum(e for e, _ in tilts) / len(tilts)
    north = sum(n for _, n in tilts) / len(tilts)
    steep_enough = math.degrees(math.atan(math.hypot(east, north))) >= FLAT
    stats["aspect"] = sector_of(facing(east, north)) if steep_enough else None
    return stats


def downhill(line: list[Point], ground: Ground) -> list[Point]:
    """The line with its higher end first. A line with an end off the ground is left as it is."""
    first, last = ground(*line[0]), ground(*line[-1])
    if first is not None and last is not None and last > first:
        return line[::-1]
    return line


def run_stats(run: dict, ground: Ground) -> dict | None:
    """A run's measurements, whole and in pieces from the top down.

    Each piece has an id, the run's OpenStreetMap number and the piece's
    place in the run counted from the top: "10133310/0" is the top piece.
    None for an open slope, which is an outline and not a way down, and
    for a run that is not on known ground.
    """
    if run.get("area"):
        return None
    line = downhill([tuple(point) for point in run["line"]], ground)
    places = walk(line)
    whole = measure(places, ground)
    if whole is None:
        return None
    count = max(1, round(places[-1][2] / PIECE))
    # Places a piece: both of its ends are in it, so pieces share their ends.
    per = (len(places) - 1) / count
    pieces = []
    for index in range(count):
        start, end = round(index * per), round((index + 1) * per)
        stats = measure(places[start : end + 1], ground)
        if stats is not None:
            pieces.append({"id": f"{run['osm']}/{index}", "from": round(places[start][2]), **stats})
    return {**whole, "pieces": pieces}


def lift_stats(lift: dict, ground: Ground) -> dict | None:
    """A lift's length and the heights of its two ends. None if an end is off the ground."""
    line = [tuple(point) for point in lift["line"]]
    ends = [ground(*line[0]), ground(*line[-1])]
    if any(height is None for height in ends):
        return None
    length = sum(math.dist(a, b) for a, b in zip(line, line[1:]))
    return {
        "length": round(length),
        "top": round(max(ends)),
        "bottom": round(min(ends)),
        "rise": round(max(ends) - min(ends)),
    }
