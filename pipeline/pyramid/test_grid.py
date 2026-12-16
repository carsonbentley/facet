"""Tests for cutting levels into tiles. Run with: python -m pytest pipeline/pyramid"""

import numpy as np

from codec import decode_tile, encode_tile
from grid import (
    TILE_CELLS,
    TILE_SAMPLES,
    TOP_LEVEL,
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
