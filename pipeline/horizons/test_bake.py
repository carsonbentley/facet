"""Tests for the whole-range bake, on a made-up pyramid of small tiles.

The pyramid has tiles of 17 samples a side, so a file has 5 places a side
and the walk is short enough for plain Python.
"""

import json
import math
import sys
from pathlib import Path

import brotli
import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent.parent / "pyramid"))

import bake
import codec
import horizon_file
from walk import ANGLE_STEP, BEARING_STEP, DIRECTIONS, FIRST_BEARING

CELLS = 16
HEIGHT = 30.0
CLIFF = 40  # the level 2 sample, counted from the west, where the ground steps up


def ground() -> np.ndarray:
    """Level 2 of the made-up range: 3 tiles by 2, with a tableland east of one line."""
    heights = np.zeros((2 * CELLS + 1, 3 * CELLS + 1), dtype=np.float32)
    heights[:, CLIFF:] = HEIGHT
    return heights


def write_pyramid(folder: Path, leave_out=()) -> None:
    """Levels 2 and 3 of the made-up range, as a published terrain would have them."""
    level2 = ground()
    levels = []
    for level, grid in ((2, level2), (3, level2[::2, ::2])):
        tiles = []
        for row in range(-(-(grid.shape[0] - 1) // CELLS)):
            for column in range(-(-(grid.shape[1] - 1) // CELLS)):
                if (level, column, row) in leave_out:
                    continue
                tile = np.full((CELLS + 1, CELLS + 1), np.nan, dtype=np.float32)
                part = grid[row * CELLS : row * CELLS + CELLS + 1, column * CELLS : column * CELLS + CELLS + 1]
                tile[: part.shape[0], : part.shape[1]] = part
                path = folder / str(level) / str(column) / f"{row}.bin"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(codec.encode_tile(tile, 0.05))
                tiles.append([column, row])
        levels.append({"level": level, "tiles": tiles})
    manifest = {
        "format": "facet-terrain/1",
        "version": "made-up-1",
        "tileSamples": CELLS + 1,
        "tilePath": "{level}/{column}/{row}.bin",
        "origin": {"easting": 0.5, "northing": 999.5},
        "tilesSha256": "abc",
        "levels": levels,
    }
    (folder / "manifest.json").write_text(json.dumps(manifest))


def read(folder: Path, level: int, column: int, row: int) -> np.ndarray:
    return horizon_file.decode(brotli.decompress((folder / str(level) / str(column) / f"{row}.bin").read_bytes()))


@pytest.fixture(scope="module")
def baked(tmp_path_factory):
    terrain = tmp_path_factory.mktemp("terrain")
    out = tmp_path_factory.mktemp("horizons") / "made-up-1-1"
    write_pyramid(terrain)
    manifest, report = bake.bake(str(terrain), "made-up-1-1", out, say=lambda text: None)
    return terrain, out, manifest, report


def test_every_tile_of_the_terrain_from_level_2_up_has_a_file(baked):
    _, out, manifest, report = baked
    files = sorted(str(path.relative_to(out)) for path in out.rglob("*.bin"))
    assert files == ["2/0/0.bin", "2/0/1.bin", "2/1/0.bin", "2/1/1.bin", "2/2/0.bin", "2/2/1.bin", "3/0/0.bin", "3/1/0.bin"]
    assert report["files"] == 8
    assert [(level["level"], level["tileCount"], level["placesApart"]) for level in manifest["levels"]] == [
        (2, 6, 16),
        (3, 2, 32),
    ]


def test_the_manifest_says_how_to_read_a_file(baked):
    _, _, manifest, _ = baked
    assert manifest["format"] == "facet-horizons/1"
    assert manifest["terrain"]["version"] == "made-up-1" and manifest["terrain"]["tilesSha256"] == "abc"
    assert manifest["placesASide"] == 5 and manifest["directions"] == DIRECTIONS
    assert manifest["firstBearing"] == FIRST_BEARING and manifest["bearingStep"] == BEARING_STEP
    assert manifest["angleStep"] == ANGLE_STEP
    assert manifest["encoding"] == "FHZ1" and manifest["contentEncoding"] == "br"


def test_a_place_west_of_the_cliff_has_it_on_its_eastern_skyline(baked):
    _, out, _, _ = baked
    # Tile 0,0 of level 2: its places are 16 m apart, and the one in column 2
    # is 32 m east of the corner. The cliff is 4 m a sample times 40 = 160 m
    # east of the corner, so 128 m away.
    skylines = read(out, 2, 0, 0)
    east = round((90 - FIRST_BEARING) / BEARING_STEP)
    west = round((270 - FIRST_BEARING) / BEARING_STEP)
    expected = math.degrees(math.atan(HEIGHT / 128))
    assert skylines[east, 2, 2] * ANGLE_STEP == pytest.approx(expected, abs=1.0)
    assert skylines[west, 2, 2] == 0
    # A place on the tableland sees nothing above it.
    assert not read(out, 2, 2, 0)[:, 2, 3].any()


def test_neighbors_share_the_places_on_their_edge(baked):
    _, out, _, _ = baked
    assert np.array_equal(read(out, 2, 0, 0)[:, :, -1], read(out, 2, 1, 0)[:, :, 0])
    assert np.array_equal(read(out, 2, 1, 0)[:, -1, :], read(out, 2, 1, 1)[:, 0, :])


def test_a_coarse_tile_has_every_second_place_of_the_tiles_under_it(baked):
    _, out, _, _ = baked
    coarse = read(out, 3, 0, 0)
    assert np.array_equal(coarse[:, :3, :3], read(out, 2, 0, 0)[:, ::2, ::2])
    assert np.array_equal(coarse[:, 2:, 2:], read(out, 2, 1, 1)[:, ::2, ::2])
    # The second coarse tile reaches past the range's eastern edge: level there.
    assert not read(out, 3, 1, 0)[:, :, 3:].any()
    assert read(out, 3, 1, 0)[:, :, :3].shape == (DIRECTIONS, 5, 3)


def test_two_bakes_write_the_same_bytes(baked, tmp_path):
    terrain, _, manifest, _ = baked
    again, _ = bake.bake(str(terrain), "made-up-1-1", tmp_path / "again", say=lambda text: None)
    assert again["tilesSha256"] == manifest["tilesSha256"]
    assert again == manifest


def test_a_tile_the_terrain_does_not_have_gets_no_file(tmp_path):
    terrain = tmp_path / "terrain"
    terrain.mkdir()
    write_pyramid(terrain, leave_out={(2, 2, 1)})
    _, report = bake.bake(str(terrain), "holed", tmp_path / "out", say=lambda text: None)
    assert report["files"] == 7
    assert not (tmp_path / "out" / "2" / "2" / "1.bin").exists()
    # Its ground is gone too: the places inside it are not on ground, and a
    # place to its west no longer has its cliff to the south-east.
    assert report["placesOnGround"] < report["places"]
    east = round((90 - FIRST_BEARING) / BEARING_STEP)
    assert read(tmp_path / "out", 2, 0, 0)[east, 2, 2] > 0
    assert read(tmp_path / "out", 2, 1, 1)[east, 4, 0] == 0


def test_the_cut_takes_places_from_where_the_tile_lies():
    everywhere = np.zeros((9, 13, 2), dtype=np.uint8)
    everywhere[..., 0] = np.arange(13)[None, :]  # each place's column
    everywhere[..., 1] = np.arange(9)[:, None]  # each place's row
    # The grid starts at tile (10, 20) of level 2. Tile (11, 21) is the
    # second across and the second down.
    cut = bake.tile_skylines(everywhere, 5, 2, 11, 21, 10, 20)
    assert cut.shape == (2, 5, 5)
    assert list(cut[0, 0]) == [4, 5, 6, 7, 8] and list(cut[1, :, 0]) == [4, 5, 6, 7, 8]
    # Tile (5, 10) of level 3 covers tiles (10..11, 20..21) of level 2.
    coarse = bake.tile_skylines(everywhere, 5, 3, 5, 10, 10, 20)
    assert list(coarse[0, 0]) == [0, 2, 4, 6, 8] and list(coarse[1, :, 0]) == [0, 2, 4, 6, 8]
