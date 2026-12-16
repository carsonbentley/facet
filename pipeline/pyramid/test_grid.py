"""Tests for cutting levels into tiles. Run with: python -m pytest pipeline/pyramid"""

import numpy as np

from codec import decode_tile, encode_tile
from grid import (
    BOX_EAST,
    BOX_NORTH,
    BOX_SOUTH,
    BOX_WEST,
    CELL_LEVEL,
    CELL_SIDE,
    TILE_CELLS,
    TILE_SAMPLES,
    TOP_LEVEL,
    cells,
    cut_level,
    snap_to_tiles,
    step_for,
    tile_bounds,
)

# A made-up mosaic: 2 by 3 level-0 tiles plus the shared edge, placed 5
# tiles east and 7 tiles south of the origin so nothing lines up with zero.
ROW0, COLUMN0 = 7 * TILE_CELLS, 5 * TILE_CELLS
ROWS, COLUMNS = 2 * TILE_CELLS + 1, 3 * TILE_CELLS + 1


def mosaic():
    y, x = np.mgrid[0:ROWS, 0:COLUMNS]
    ground = 2400 + 120 * np.sin(x / 140) + 90 * np.cos(y / 110) + 0.3 * y
    return ground.astype(np.float32)


def test_level_0_is_cut_into_the_tiles_the_data_fills():
    tiles = {(c, r): t for c, r, t in cut_level(mosaic(), ROW0, COLUMN0, 0)}
    assert sorted(tiles) == [(c, r) for c in (5, 6, 7) for r in (7, 8)]
    assert all(t.shape == (TILE_SAMPLES, TILE_SAMPLES) for t in tiles.values())
    assert all(np.isfinite(t).all() for t in tiles.values())


def test_neighbors_share_their_edge_samples_exactly():
    tiles = {(c, r): t for c, r, t in cut_level(mosaic(), ROW0, COLUMN0, 0)}
    assert np.array_equal(tiles[5, 7][:, -1], tiles[6, 7][:, 0])
    assert np.array_equal(tiles[5, 7][-1, :], tiles[5, 8][0, :])
    # And they still do after packing, because both are rounded the same way
    # only if their bases agree, which is not promised. The promise is about
    # heights: within one step of each other.
    east = decode_tile(encode_tile(tiles[5, 7], 0.02))[:, -1]
    west = decode_tile(encode_tile(tiles[6, 7], 0.02))[:, 0]
    assert np.abs(east - west).max() <= 0.02 + 1e-3


def test_every_level_decodes_back_to_the_mosaic():
    source = mosaic()
    for level in range(TOP_LEVEL + 1):
        stride, step = 1 << level, step_for(level)
        found = 0
        for column, row, tile in cut_level(source, ROW0, COLUMN0, level):
            decoded = decode_tile(encode_tile(tile, step))
            for i in range(TILE_SAMPLES):
                # This tile row's place in the mosaic, if it is inside it.
                y = (row * TILE_CELLS + i) * stride - ROW0
                if not 0 <= y < ROWS:
                    assert np.isnan(decoded[i]).all()
                    continue
                x = (column * TILE_CELLS + np.arange(TILE_SAMPLES)) * stride - COLUMN0
                inside = (x >= 0) & (x < COLUMNS)
                assert np.isnan(decoded[i][~inside]).all()
                assert np.abs(decoded[i][inside] - source[y, x[inside]]).max() <= step / 2 + 2e-4
                found += int(inside.sum())
        assert found > 0, f"level {level} has no tiles"


def test_a_coarse_sample_is_the_fine_sample_at_the_same_place():
    source = mosaic()
    fine = {(c, r): t for c, r, t in cut_level(source, ROW0, COLUMN0, 0)}
    coarse = {(c, r): t for c, r, t in cut_level(source, ROW0, COLUMN0, 1)}
    # Level-1 tile (3, 3) covers level-0 tiles (6..7, 6..7). Its sample
    # (row 256 + k, column j) is level-0 sample (row 7*512 + 2k, column 6*512 + 2j).
    parent, child = coarse[3, 3], fine[6, 7]
    assert np.array_equal(parent[256:, :257], child[::2, ::2])


def test_a_tile_holding_only_a_shared_edge_is_not_written():
    # One tile's worth of cells plus the shared edge must give one tile, not four.
    one = mosaic()[: TILE_CELLS + 1, : TILE_CELLS + 1]
    assert [(c, r) for c, r, _ in cut_level(one, ROW0, COLUMN0, 0)] == [(5, 7)]


def test_missing_ground_stays_missing():
    source = mosaic()
    source[:, : TILE_CELLS + 1] = np.nan  # the western tile column has no data
    tiles = {(c, r) for c, r, _ in cut_level(source, ROW0, COLUMN0, 0)}
    assert tiles == {(c, r) for c in (6, 7) for r in (7, 8)}


def test_snapping_an_area_gives_whole_tiles_plus_the_shared_edge():
    area = snap_to_tiles(443_000, 4_493_000, 447_000, 4_497_000)
    assert (area["west"] - 418_000) % TILE_CELLS == 0
    assert (4_588_000 - area["north"]) % TILE_CELLS == 0
    assert (area["east"] - area["west"] - 1) % TILE_CELLS == 0
    assert (area["north"] - area["south"] - 1) % TILE_CELLS == 0
    assert area["west"] <= 443_000 and area["east"] >= 447_000
    assert area["south"] <= 4_493_000 and area["north"] >= 4_497_000


def test_tile_bounds_follow_the_addressing_rule():
    bounds = tile_bounds(0, 0, 0)
    assert bounds["west"] == 418_000.5 and bounds["north"] == 4_587_999.5
    assert bounds["east"] - bounds["west"] == 512
    parent, child = tile_bounds(3, 2, 5), tile_bounds(2, 4, 10)
    assert (parent["west"], parent["north"]) == (child["west"], child["north"])
    assert parent["east"] - parent["west"] == 2 * (child["east"] - child["west"])


def test_the_box_divides_into_cells_that_hold_every_sample_once():
    box = snap_to_tiles(BOX_WEST, BOX_SOUTH, BOX_EAST, BOX_NORTH)
    found = cells(box)
    assert len(found) == 12 * 31
    assert len({(cell["column"], cell["row"]) for cell in found}) == len(found)
    # Leaving out the row and column a cell shares with the next one, the
    # cells' samples add up to the box, so nothing is missed or counted twice.
    own = sum(
        min(cell["east"] - cell["west"], CELL_SIDE) * min(cell["north"] - cell["south"], CELL_SIDE)
        for cell in found
    )
    assert own == (BOX_EAST - BOX_WEST) * (BOX_NORTH - BOX_SOUTH)
    for cell in found:
        assert BOX_WEST <= cell["west"] < cell["east"] <= BOX_EAST
        assert BOX_SOUTH <= cell["south"] < cell["north"] <= BOX_NORTH
        assert (cell["west"] - BOX_WEST) % CELL_SIDE == 0
        assert (BOX_NORTH - cell["north"]) % CELL_SIDE == 0


def test_a_cell_reaches_one_sample_onto_its_neighbors():
    box = snap_to_tiles(BOX_WEST, BOX_SOUTH, BOX_EAST, BOX_NORTH)
    at = {(cell["column"], cell["row"]): cell for cell in cells(box)}
    assert at[0, 0]["east"] == at[1, 0]["west"] + 1
    assert at[0, 0]["south"] == at[0, 1]["north"] - 1
    # The last cells stop at the box, which has nothing beyond it to share.
    assert at[11, 30]["east"] == BOX_EAST and at[11, 30]["south"] == BOX_SOUTH


def test_cutting_cell_by_cell_gives_the_same_tiles_as_cutting_in_one_piece():
    # A made-up mosaic of 4 by 4 level-0 tiles around the corner where four
    # cells meet, so each cell holds a quarter of it. This is box.py's method
    # without the files: each cell cuts its own tiles up to CELL_LEVEL and
    # keeps every 16th sample, and the levels above are cut from what was kept.
    row0, column0 = CELL_SIDE - 2 * TILE_CELLS, 2 * CELL_SIDE - 2 * TILE_CELLS
    side = 4 * TILE_CELLS + 1
    y, x = np.mgrid[0:side, 0:side]
    source = (2400 + 120 * np.sin(x / 140) + 90 * np.cos(y / 110) + 0.3 * y).astype(np.float32)
    source[100:300, 900:1300] = np.nan  # a hole, which must come through as one
    area = {
        "west": BOX_WEST + column0,
        "east": BOX_WEST + column0 + side,
        "north": BOX_NORTH - row0,
        "south": BOX_NORTH - row0 - side,
    }

    in_one_piece = {
        (level, column, row): tile
        for level in range(TOP_LEVEL + 1)
        for column, row, tile in cut_level(source, row0, column0, level)
    }

    by_cell = {}
    kept_stride = 2 << CELL_LEVEL
    kept = np.full((-(-side // kept_stride), -(-side // kept_stride)), np.nan, dtype=np.float32)
    found = cells(area)
    assert len(found) == 4
    for cell in found:
        top, left = BOX_NORTH - cell["north"], cell["west"] - BOX_WEST
        piece = source[
            top - row0 : BOX_NORTH - cell["south"] - row0,
            left - column0 : cell["east"] - BOX_WEST - column0,
        ]
        for level in range(CELL_LEVEL + 1):
            for column, row, tile in cut_level(piece, top, left, level):
                assert (level, column, row) not in by_cell, "two cells wrote the same tile"
                by_cell[level, column, row] = tile
        thinned = piece[::kept_stride, ::kept_stride]
        r, c = (top - row0) // kept_stride, (left - column0) // kept_stride
        kept[r : r + thinned.shape[0], c : c + thinned.shape[1]] = thinned
    for level in range(CELL_LEVEL + 1, TOP_LEVEL + 1):
        above = level - CELL_LEVEL - 1
        for column, row, tile in cut_level(
            kept, row0 // kept_stride, column0 // kept_stride, above
        ):
            by_cell[level, column, row] = tile

    assert sorted(by_cell) == sorted(in_one_piece)
    for name, tile in in_one_piece.items():
        assert np.array_equal(by_cell[name], tile, equal_nan=True), name
