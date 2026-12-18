"""Tests for reading heights back out of a pyramid. The pyramid is made up, in a temporary folder."""

import gzip
import json
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent / "pyramid"))

import codec  # noqa: E402
import terrain  # noqa: E402

SAMPLES = 9
ORIGIN = {"easting": 440000.0, "northing": 4500000.0}


def slope(x, y):
    """A hillside with a known height everywhere, in whole steps of the tile's own."""
    return 2000.0 + 0.5 * (x - ORIGIN["easting"]) + 0.25 * (ORIGIN["northing"] - y)


def pyramid(folder, level=2, tiles=((0, 0), (1, 0)), pack=lambda data: data, hole=None):
    """Writes a small pyramid of one level whose ground is `slope`, and returns its folder."""
    spacing = 2**level
    cells = SAMPLES - 1
    for column, row in tiles:
        heights = np.empty((SAMPLES, SAMPLES), dtype=np.float32)
        for j in range(SAMPLES):
            for i in range(SAMPLES):
                x = ORIGIN["easting"] + (column * cells + i) * spacing
                y = ORIGIN["northing"] - (row * cells + j) * spacing
                heights[j, i] = np.nan if hole == (column, row, i, j) else slope(x, y)
        path = folder / str(level) / str(column) / f"{row}.bin"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(pack(codec.encode_tile(heights, 0.25)))
    manifest = {
        "format": "facet-terrain/1",
        "origin": ORIGIN,
        "tileSamples": SAMPLES,
        "tilePath": "{level}/{column}/{row}.bin",
        "levels": [{"level": level, "tiles": [list(tile) for tile in tiles]}],
    }
    (folder / "manifest.json").write_text(json.dumps(manifest))
    return str(folder)


def test_heights_come_back_at_samples_between_them_and_across_tiles(tmp_path):
    ground = terrain.Terrain(pyramid(tmp_path))
    east, north = ORIGIN["easting"], ORIGIN["northing"]
    # On a sample, between four samples, and between the last column of one tile and the next tile.
    for x, y in [
        (east + 8, north - 12),
        (east + 9.5, north - 13.0),
        (east + 31, north - 5),
        (east + 45.5, north - 20.2),
    ]:
        assert ground.height(x, y) == pytest.approx(slope(x, y), abs=0.01)
    # Two tiles were read, once each, however many places were asked for.
    assert ground.fetched == 2


def test_a_place_off_the_built_ground_has_no_height_and_costs_no_fetch(tmp_path):
    ground = terrain.Terrain(pyramid(tmp_path))
    east, north = ORIGIN["easting"], ORIGIN["northing"]
    assert ground.height(east - 10, north - 10) is None
    assert ground.height(east + 10, north - 40) is None
    assert ground.height(east + 200, north - 10) is None
    assert ground.fetched == 0


def test_a_place_beside_a_sample_with_no_data_has_no_height(tmp_path):
    ground = terrain.Terrain(pyramid(tmp_path, hole=(0, 0, 3, 3)))
    east, north = ORIGIN["easting"], ORIGIN["northing"]
    assert ground.height(east + 13, north - 13) is None
    assert ground.height(east + 21, north - 13) == pytest.approx(
        slope(east + 21, north - 13), abs=0.01
    )


def test_gzipped_tiles_are_read_like_plain_ones(tmp_path):
    ground = terrain.Terrain(pyramid(tmp_path, pack=gzip.compress))
    east, north = ORIGIN["easting"], ORIGIN["northing"]
    assert ground.height(east + 9.5, north - 13) == pytest.approx(
        slope(east + 9.5, north - 13), abs=0.01
    )


def test_another_format_is_refused(tmp_path):
    folder = pyramid(tmp_path)
    manifest = json.loads((tmp_path / "manifest.json").read_text())
    (tmp_path / "manifest.json").write_text(json.dumps({**manifest, "format": "facet-terrain/9"}))
    with pytest.raises(ValueError, match="facet-terrain/9"):
        terrain.Terrain(folder)
