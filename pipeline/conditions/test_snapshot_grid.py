"""Tests for the snapshot grid and its file. Run with: python -m pytest pipeline/conditions"""

import struct
import sys
from pathlib import Path

import numpy as np
import pytest

import snapshot_grid as grid

sys.path.insert(0, str(Path(__file__).parent.parent / "pyramid"))
import codec  # noqa: E402


def snow(rows=247, columns=97, seed=3):
    """Something like a day's depth in mm, with a lake that has no value."""
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:rows, 0:columns]
    stored = (400 + 300 * np.sin(x / 11) * np.cos(y / 17) + rng.integers(0, 5, (rows, columns))).astype(np.uint16)
    stored[40:44, 3:9] = grid.NO_VALUE
    return stored


def test_the_grid_spans_the_box_every_500_m():
    east, north = grid.samples()
    assert east.shape == north.shape == (247, 97)
    assert (east[0, 0], north[0, 0]) == (418_000, 4_588_000)
    assert (east[-1, -1], north[-1, -1]) == (466_000, 4_465_000)
    assert east[0, 1] - east[0, 0] == 500 and north[0, 0] - north[1, 0] == 500


# From pyproj, EPSG:26912 to EPSG:4326, on 2026-12-20.
@pytest.mark.parametrize(
    "easting, northing, longitude, latitude",
    [
        (418_000, 4_588_000, -111.98155326031463, 41.439387583118936),
        (466_000, 4_465_000, -111.40027591762829, 40.33484781684807),
        (445_000, 4_495_000, -111.65009385810596, 40.60398291359969),
    ],
)
def test_grid_meters_become_the_degrees_pyproj_gives(easting, northing, longitude, latitude):
    lon, lat = grid.to_lonlat(easting, northing)
    # A hundred-millionth of a degree is a millimeter on the ground.
    assert abs(lon - longitude) < 1e-8 and abs(lat - latitude) < 1e-8


def test_a_grid_comes_back_as_it_went_in():
    stored = snow()
    packed = grid.pack(stored)
    assert packed[:4] == b"FCG1"
    assert struct.unpack_from("<HH", packed, 4) == (97, 247)
    assert len(packed) == 8 + 2 * 97 * 247
    assert np.array_equal(grid.unpack(packed), stored)


def test_the_samples_are_packed_exactly_as_a_terrain_tile_is():
    stored = snow(rows=33, columns=33)
    packed = grid.pack(stored)
    as_tile = codec.HEADER.pack(codec.MAGIC, 0.0, 1.0, 33, 0) + packed[grid.HEADER.size :]
    assert np.array_equal(codec.decode_stored(as_tile), stored)


def test_no_value_is_65535_and_survives():
    values = np.array([[0.0, 12.4, np.nan], [65534.0, 12.6, 3.0]])
    stored = grid.to_stored(values)
    assert stored.tolist() == [[0, 12, 65535], [65534, 13, 3]]
    assert np.array_equal(grid.unpack(grid.pack(stored)), stored)


def test_a_value_that_does_not_fit_is_refused():
    with pytest.raises(ValueError):
        grid.to_stored(np.array([[65535.0]]))
    with pytest.raises(ValueError):
        grid.to_stored(np.array([[-3.0]]))


def test_a_file_that_is_not_a_grid_is_refused():
    packed = grid.pack(snow(rows=4, columns=5))
    with pytest.raises(ValueError):
        grid.unpack(b"FHT1" + packed[4:])
    with pytest.raises(ValueError):
        grid.unpack(packed[:-1])


def test_a_real_sized_day_is_a_few_kilobytes():
    assert len(grid.compress(grid.pack(snow()))) < 30_000


def wind(seed=5):
    """Three grids like an hour of wind: two parts either side of 30,000, and a gust."""
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:247, 0:97]
    east = (30_000 + 80 * np.sin(y / 23) + rng.integers(-3, 4, (247, 97))).astype(np.uint16)
    north = (30_000 - 120 * np.cos(x / 19) + rng.integers(-3, 4, (247, 97))).astype(np.uint16)
    gust = (150 + 60 * np.sin(x / 7) * np.sin(y / 13) + rng.integers(0, 4, (247, 97))).astype(np.uint16)
    return [east, north, gust]


def test_a_file_of_several_grids_says_how_many_and_reads_back_in_order():
    grids = wind()
    packed = grid.pack_many(grids)
    assert struct.unpack_from("<4sHHH", packed) == (b"FCG2", 97, 247, 3)
    assert len(packed) == 10 + 3 * 2 * 97 * 247
    back = grid.unpack_many(packed)
    assert len(back) == 3
    for was, now in zip(grids, back):
        assert np.array_equal(was, now)


def test_each_grid_of_several_is_packed_as_the_one_grid_of_a_snow_file():
    grids = wind()
    packed = grid.pack_many(grids)
    each = 2 * 97 * 247
    for g, stored in enumerate(grids):
        assert packed[10 + g * each : 10 + (g + 1) * each] == grid.pack(stored)[8:]


def test_the_two_versions_do_not_read_each_other_and_a_cut_file_is_refused():
    grids = wind()
    with pytest.raises(ValueError):
        grid.unpack_many(grid.pack(grids[0]))
    with pytest.raises(ValueError):
        grid.unpack(grid.pack_many(grids))
    with pytest.raises(ValueError):
        grid.unpack_many(grid.pack_many(grids)[:-1])
    with pytest.raises(ValueError):
        grid.pack_many([grids[0], grids[1][:10]])
    with pytest.raises(ValueError):
        grid.pack_many([])
