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
