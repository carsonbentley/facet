"""Tests for the horizon file. They need numpy and nothing else."""

import struct

import numpy as np
import pytest

import horizon_file


def some_skylines(seed=1, directions=23, places=9):
    return np.random.default_rng(seed).integers(0, 256, (directions, places, places), dtype=np.uint8)


def test_any_bytes_come_back_as_they_went_in():
    # Every value from 0 to 255 next to every other: the differences wrap.
    skylines = some_skylines()
    data = horizon_file.encode(skylines, 56.25, 11.25, 75 / 255)
    assert np.array_equal(horizon_file.decode(data), skylines)


def test_the_header_says_what_the_file_holds():
    data = horizon_file.encode(some_skylines(directions=5, places=3), 56.25, 11.25, 75 / 255)
    assert data[:4] == b"FHZ1"
    assert len(data) == 20 + 5 * 3 * 3
    header = horizon_file.read_header(data)
    assert (header["places"], header["directions"]) == (3, 5)
    assert header["firstBearing"] == 56.25 and header["bearingStep"] == 11.25
    assert header["angleStep"] == pytest.approx(75 / 255)


def test_the_bytes_are_the_ones_the_page_is_told_to_expect():
    # Worked by hand from the text at the top of horizon_file.py. Two
    # directions over two places a side.
    skylines = np.array([[[10, 12], [0, 255]], [[11, 12], [3, 250]]], dtype=np.uint8)
    data = horizon_file.encode(skylines, 0.0, 90.0, 1.0)
    # From the west: 10, 2, 0, 255 and 11, 1, 3, 247. The second direction
    # less the first: 1, -1, 3, -8. 255 wraps to -1.
    # Folded: 10 -> 20, 2 -> 4, 0 -> 0, -1 -> 1, then 1 -> 2, -1 -> 1, 3 -> 6, -8 -> 15.
    assert list(data[20:]) == [20, 4, 0, 1, 2, 1, 6, 15]
    assert struct.unpack_from("<H", data, 4)[0] == 2 and data[6] == 2


def test_smooth_skylines_pack_to_small_numbers():
    row = np.arange(40, 49, dtype=np.uint8)
    skylines = np.stack([np.tile(row + d, (9, 1)) for d in range(23)])
    packed = np.frombuffer(horizon_file.encode(skylines, 56.25, 11.25, 75 / 255), dtype=np.uint8, offset=20)
    # Only the first place of each row of the first direction is far from zero.
    assert (packed > 4).sum() == 9


def test_degrees_are_stored_units_times_the_step():
    skylines = np.full((2, 2, 2), 51, dtype=np.uint8)
    data = horizon_file.encode(skylines, 56.25, 11.25, 75 / 255)
    assert horizon_file.degrees(data)[0, 0, 0] == pytest.approx(15.0)


def test_a_file_cut_short_or_of_another_kind_is_refused():
    data = horizon_file.encode(some_skylines(), 56.25, 11.25, 75 / 255)
    with pytest.raises(ValueError):
        horizon_file.read_header(data[:-1])
    with pytest.raises(ValueError):
        horizon_file.read_header(b"FHT1" + data[4:])


def test_only_bytes_over_a_square_are_taken():
    with pytest.raises(ValueError):
        horizon_file.encode(np.zeros((23, 3, 4), dtype=np.uint8), 56.25, 11.25, 75 / 255)
    with pytest.raises(ValueError):
        horizon_file.encode(np.zeros((23, 3, 3), dtype=np.float32), 56.25, 11.25, 75 / 255)
