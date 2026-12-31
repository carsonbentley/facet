"""The walk that finds a skyline (ADR 015).

From a place, walk toward a direction and keep the steepest line of sight to
any ground on the way. The walk steps a meter at a time for the first 64 m
and then by one sixty-fourth of the distance walked so far. It stops when it
leaves the ground it was given, or when no ground anywhere could stand above
the line of sight it has already found.

The ground is given as a ladder of levels of the terrain pyramid, each a
grid of heights with its own spacing. Near the place the walk reads the
finest level it was given, and further out a coarser one: a level is read
once the walk's steps are as long as that level's spacing. A coarse level
holds every second sample of the level below and nothing is averaged, so
what it says at a sample is the ground's true height there.

With numba the loops are compiled and run on every processor. Without it
they are plain Python, which is enough for the tests' small made-up ground.
"""

from __future__ import annotations

import math

import numpy as np

try:
    from numba import njit, prange
except ImportError:  # the tests run without it

    def njit(*args, **kwargs):
        if args and callable(args[0]):
            return args[0]
        return lambda function: function

    prange = range

# The directions a file holds. Over the whole year and the whole box the sun
# is never outside 57.7 to 303.2 degrees on the grid while it is up.
FIRST_BEARING = 56.25
BEARING_STEP = 11.25
DIRECTIONS = 23
# A stored skyline is a whole number of these steps above level, in one byte.
ANGLE_STEP = 75.0 / 255.0
# A step of the walk: a meter, or this share of the distance walked so far.
STEP_SHARE = 1.0 / 64.0


def bearings() -> np.ndarray:
    return FIRST_BEARING + BEARING_STEP * np.arange(DIRECTIONS)


class Ladder:
    """Levels of ground for the walk to read, finest first.

    Each level is a grid of heights in meters, NaN where there is no ground,
    rows counting south and columns east. `west` and `north` say where its
    first sample is, in meters east and south of a corner all levels share.
    A level need not cover everything: a place outside it is read from the
    next level down the ladder.
    """

    def __init__(self):
        self.grids: list[np.ndarray] = []
        self.spacing: list[float] = []
        self.west: list[float] = []
        self.north: list[float] = []
        self._packed = None

    def add(self, heights: np.ndarray, spacing: float, west: float = 0.0, north: float = 0.0) -> "Ladder":
        if self.spacing and spacing <= self.spacing[-1]:
            raise ValueError("levels are added finest first")
        self.grids.append(np.ascontiguousarray(heights, dtype=np.float32))
        self.spacing.append(float(spacing))
        self.west.append(float(west))
        self.north.append(float(north))
        self._packed = None
        return self

    def packed(self):
        """The levels as flat arrays, which is what the compiled walk takes."""
        if not self.grids:
            raise ValueError("a ladder needs a level")
        if self._packed is not None:
            return self._packed
        data = np.concatenate([grid.ravel() for grid in self.grids])
        sizes = [grid.size for grid in self.grids]
        offset = np.array([sum(sizes[:k]) for k in range(len(sizes))], dtype=np.int64)
        rows = np.array([grid.shape[0] for grid in self.grids], dtype=np.int64)
        columns = np.array([grid.shape[1] for grid in self.grids], dtype=np.int64)
        self._packed = (
            data,
            offset,
            rows,
            columns,
            np.array(self.spacing, dtype=np.float64),
            np.array(self.west, dtype=np.float64),
            np.array(self.north, dtype=np.float64),
        )
        return self._packed


@njit(cache=True)
def _ground(data, offset, rows, columns, spacing, west, north, first, x, y):
    """The ground at a place, from the finest level at or after `first` that holds it.

    Blended from the four samples around the place. NaN when no level has
    all four.
    """
    for k in range(first, offset.shape[0]):
        u = (x - west[k]) / spacing[k]
        v = (y - north[k]) / spacing[k]
        if u < 0 or v < 0 or u > columns[k] - 1 or v > rows[k] - 1:
            continue
        column = min(int(u), columns[k] - 2)
        row = min(int(v), rows[k] - 2)
        fx = u - column
        fy = v - row
        at = offset[k] + row * columns[k] + column
        top = data[at] * (1 - fx) + data[at + 1] * fx
        bottom = data[at + columns[k]] * (1 - fx) + data[at + columns[k] + 1] * fx
        ground = top * (1 - fy) + bottom * fy
        if not math.isnan(ground):
            return ground
    return math.nan


@njit(parallel=True, cache=True)
def _walk_all(data, offset, rows, columns, spacing, west, north, xs, ys, heights, directions, highest):
    """Skylines as stored steps, for each place and each direction."""
    out = np.zeros((xs.shape[0], directions.shape[0]), dtype=np.uint8)
    levels = offset.shape[0]
    # The walk may read level k once its steps are as long as that level's spacing.
    for p in prange(xs.shape[0]):
        h0 = heights[p]
        if math.isnan(h0):
            continue
        for d in range(directions.shape[0]):
            east = math.sin(math.radians(directions[d]))
            south = -math.cos(math.radians(directions[d]))
            best = 0.0
            t = 1.0
            first = 0
            while True:
                if (highest - h0) / t <= best:
                    break
                step = max(1.0, t * STEP_SHARE)
                while first < levels - 1 and spacing[first + 1] <= step:
                    first += 1
                ground = _ground(
                    data, offset, rows, columns, spacing, west, north, first,
                    xs[p] + t * east, ys[p] + t * south,
                )
                if math.isnan(ground):
                    # Off every level: the walk has left the ground it was
                    # given, unless a coarser level still reaches further.
                    last = levels - 1
                    x = xs[p] + t * east
                    y = ys[p] + t * south
                    if (
                        x < west[last]
                        or y < north[last]
                        or x > west[last] + (columns[last] - 1) * spacing[last]
                        or y > north[last] + (rows[last] - 1) * spacing[last]
                    ):
                        break
                else:
                    slope = (ground - h0) / t
                    if slope > best:
                        best = slope
                t += step
            steps = math.floor(math.degrees(math.atan(best)) / ANGLE_STEP + 0.5)
            out[p, d] = min(steps, 255)
    return out


def skylines(ladder: Ladder, xs, ys, heights, directions=None, highest: float | None = None) -> np.ndarray:
    """The skyline at each place in each direction, as the bytes a file holds.

    `xs` and `ys` are meters east and south of the ladder's corner, and
    `heights` the ground at each place, NaN for a place with no ground, which
    gets a level skyline. `highest` is the highest ground anywhere, which
    lets a walk stop early. The result has a row for each place and a column
    for each direction.
    """
    packed = ladder.packed()
    if highest is None:
        highest = max(float(np.nanmax(grid)) for grid in ladder.grids)
    if directions is None:
        directions = bearings()
    return _walk_all(
        *packed,
        np.ascontiguousarray(xs, dtype=np.float64),
        np.ascontiguousarray(ys, dtype=np.float64),
        np.ascontiguousarray(heights, dtype=np.float32),
        np.ascontiguousarray(directions, dtype=np.float64),
        float(highest),
    )
