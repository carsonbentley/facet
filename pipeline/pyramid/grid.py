"""The pyramid's grid: where tiles are, at every level (ADR 010).

Positions are counted in level-0 samples from the pyramid's origin, which is
the north-west sample of the Wasatch box. `column` counts east and `row`
counts south. Level 0 has samples 1 m apart, and each level above doubles
the spacing, so level L holds every 2^L-th sample of level 0.
"""

from __future__ import annotations

import numpy as np

# The north-west corner of the Wasatch box (pipeline/sources/wasatch.json).
# The origin sample is the source pixel centered half a meter inside it.
BOX_WEST, BOX_NORTH = 418_000, 4_588_000
BOX_EAST, BOX_SOUTH = 466_000, 4_465_000
ORIGIN_EASTING, ORIGIN_NORTHING = BOX_WEST + 0.5, BOX_NORTH - 0.5

TILE_CELLS = 512
TILE_SAMPLES = TILE_CELLS + 1  # neighbors share their edge samples
# Level 8 is the first whose single tile (131 km wide) holds the whole box.
TOP_LEVEL = 8

# Meters per stored unit. 2 cm holds 1,310 m of relief in a tile and 5 cm
# holds 3,276 m, which no tile in the Wasatch exceeds.
STEPS = {0: 0.02, 1: 0.02}
COARSE_STEP = 0.05


def step_for(level: int) -> float:
    return STEPS.get(level, COARSE_STEP)


def snap_to_tiles(west: int, south: int, east: int, north: int) -> dict:
    """The smallest run of whole level-0 tiles that holds an area, as an area to mosaic.

    The result reaches one sample further east and south than the tiles'
    cells, because a tile's last column and row are its neighbors' first.
    """
    first_column = (west - BOX_WEST) // TILE_CELLS
    last_column = -(-(east - BOX_WEST) // TILE_CELLS)
    first_row = (BOX_NORTH - north) // TILE_CELLS
    last_row = -(-(BOX_NORTH - south) // TILE_CELLS)
    return {
        "west": BOX_WEST + first_column * TILE_CELLS,
        "east": min(BOX_WEST + last_column * TILE_CELLS + 1, BOX_EAST),
        "north": BOX_NORTH - first_row * TILE_CELLS,
        "south": max(BOX_NORTH - last_row * TILE_CELLS - 1, BOX_SOUTH),
    }


def cut_level(level0: np.ndarray, row0: int, column0: int, level: int):
    """Yields (column, row, heights) for every tile of one level that the data reaches.

    `level0` holds level-0 heights, NaN where there are none, and its first
    sample is `row0` samples south and `column0` samples east of the origin.

    Coarser levels keep every 2^level-th sample and filter nothing, so a
    sample at a coarse level is exactly the sample at the same place in the
    level below. A tile is yielded only if it has data somewhere inside
    it. Data on its outer rows and columns alone does not count, because
    those samples are shared with a neighbor that holds them too.
    """
    stride = 1 << level
    # The first sample of this level inside the data, in level-0 counts.
    skip_rows, skip_columns = -row0 % stride, -column0 % stride
    thinned = level0[skip_rows::stride, skip_columns::stride]
    if thinned.size == 0:
        return
    # Where that sample is, counted in this level's samples from the origin.
    first_row, first_column = (row0 + skip_rows) // stride, (column0 + skip_columns) // stride
    last_row, last_column = first_row + thinned.shape[0] - 1, first_column + thinned.shape[1] - 1

    for row in range(first_row // TILE_CELLS, last_row // TILE_CELLS + 1):
        for column in range(first_column // TILE_CELLS, last_column // TILE_CELLS + 1):
            tile = np.full((TILE_SAMPLES, TILE_SAMPLES), np.nan, dtype=np.float32)
            # The tile's samples run from top..top+512 and left..left+512.
            top, left = row * TILE_CELLS, column * TILE_CELLS
            r0, r1 = max(top, first_row), min(top + TILE_CELLS, last_row)
            c0, c1 = max(left, first_column), min(left + TILE_CELLS, last_column)
            if r1 < r0 or c1 < c0:
                continue
            tile[r0 - top : r1 - top + 1, c0 - left : c1 - left + 1] = thinned[
                r0 - first_row : r1 - first_row + 1, c0 - first_column : c1 - first_column + 1
            ]
            if np.isfinite(tile[1:TILE_CELLS, 1:TILE_CELLS]).any():
                yield column, row, tile


# The whole box is built one cell at a time (box.py). A cell is the ground
# under one tile of this level: 4,096 m on a side, 8 by 8 level-0 tiles. Every
# tile at this level or below lies inside one cell, so a cell can cut and
# check its own tiles with nothing from its neighbors but the edge they share.
CELL_LEVEL = 3
CELL_SIDE = TILE_CELLS << CELL_LEVEL  # in level-0 samples, which are meters


def cells(area: dict) -> list[dict]:
    """The cells an area touches, north to south and west to east.

    `area` is a rectangle already snapped to whole tiles. Each cell is
    {"column", "row", "west", "east", "south", "north"}: its address as a
    tile of CELL_LEVEL, and the part of the area to mosaic for it. Like the
    area itself, that part reaches one sample further east and south than
    the cell, onto the samples it shares with its neighbors.
    """
    column0, row0 = area["west"] - BOX_WEST, BOX_NORTH - area["north"]
    column1, row1 = area["east"] - BOX_WEST, BOX_NORTH - area["south"]
    found = []
    # The last sample of the area is a shared edge (or the box's own edge),
    # so the last cell is the one holding the sample before it.
    for row in range(row0 // CELL_SIDE, (row1 - 2) // CELL_SIDE + 1):
        for column in range(column0 // CELL_SIDE, (column1 - 2) // CELL_SIDE + 1):
            found.append(
                {
                    "column": column,
                    "row": row,
                    "west": BOX_WEST + max(column * CELL_SIDE, column0),
                    "east": BOX_WEST + min((column + 1) * CELL_SIDE + 1, column1),
                    "north": BOX_NORTH - max(row * CELL_SIDE, row0),
                    "south": BOX_NORTH - min((row + 1) * CELL_SIDE + 1, row1),
                }
            )
    return found


def tile_bounds(level: int, column: int, row: int) -> dict:
    """The UTM position of a tile's first and last samples (pixel centers)."""
    span = TILE_CELLS << level
    return {
        "west": ORIGIN_EASTING + column * span,
        "east": ORIGIN_EASTING + (column + 1) * span,
        "north": ORIGIN_NORTHING - row * span,
        "south": ORIGIN_NORTHING - (row + 1) * span,
    }
