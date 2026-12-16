"""Tests for the tile format. Run with: python -m pytest pipeline/pyramid"""

import numpy as np
import pytest

from codec import (
    HEADER,
    NO_DATA,
    ReliefTooLarge,
    decode_stored,
    decode_tile,
    encode_tile,
    read_header,
)


def hills(size=65, seed=1):
    """Smooth ground with some roughness, in meters."""
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:size, 0:size]
    ground = 2500 + 80 * np.sin(x / 9) + 60 * np.cos(y / 7) + 0.9 * x
    return (ground + rng.normal(0, 0.05, ground.shape)).astype(np.float32)


@pytest.mark.parametrize("step", [0.02, 0.05])
def test_heights_come_back_within_half_a_step(step):
    heights = hills()
    decoded = decode_tile(encode_tile(heights, step))
    # Half a step, plus what float32 can hold at 2,500 m.
    assert np.abs(decoded.astype(np.float64) - heights).max() <= step / 2 + 2e-4


def test_header_says_what_the_tile_is():
    heights = hills(size=33)
    data = encode_tile(heights, 0.02)
    base, step, size = read_header(data)
    assert data[:4] == b"FHT1"
    assert base == np.floor(heights.min()) and base <= heights.min()
    assert step == np.float32(0.02) and size == 33
    assert len(data) == HEADER.size + 2 * 33 * 33


def test_missing_samples_stay_missing():
    heights = hills()
    heights[10:20, 30:] = np.nan
    heights[0, 0] = np.nan
    decoded = decode_tile(encode_tile(heights, 0.02))
    assert np.array_equal(np.isnan(decoded), np.isnan(heights))
    assert (decode_stored(encode_tile(heights, 0.02))[10:20, 30:] == NO_DATA).all()


def test_stored_values_survive_the_predictor_exactly():
    # Random values over the whole 16-bit range are the worst case for the
    # wrapping arithmetic: every difference overflows somewhere.
    rng = np.random.default_rng(7)
    stored = rng.integers(0, 65535, size=(17, 17))
    stored[0, 0] = 0  # so the base is exactly 1,000 m
    heights = (1000 + stored * 0.05).astype(np.float64)
    assert np.array_equal(decode_stored(encode_tile(heights, 0.05)), stored)


def test_the_largest_relief_that_fits_is_accepted_and_more_is_refused():
    flat = np.full((9, 9), 1000.0)
    fits = flat.copy()
    fits[4, 4] = 1000.0 + 65534 * 0.02
    assert decode_stored(encode_tile(fits, 0.02))[4, 4] == 65534
    too_tall = flat.copy()
    too_tall[4, 4] = 1000.0 + 65535 * 0.02
    with pytest.raises(ReliefTooLarge):
        encode_tile(too_tall, 0.02)


def test_an_empty_tile_is_refused():
    with pytest.raises(ValueError):
        encode_tile(np.full((9, 9), np.nan), 0.02)


def test_smooth_ground_packs_into_small_numbers():
    # A tilted plane is predicted exactly, so past the first row and column
    # every stored byte is zero. This is why the format compresses well.
    y, x = np.mgrid[0:33, 0:33]
    plane = 2000 + 0.5 * x + 0.25 * y
    body = np.frombuffer(encode_tile(plane, 0.05), dtype=np.uint8, offset=HEADER.size)
    low = body[: 33 * 33].reshape(33, 33)
    assert not low[1:, 1:].any()


def test_a_damaged_file_is_refused():
    data = encode_tile(hills(size=17), 0.02)
    with pytest.raises(ValueError):
        read_header(b"NOPE" + data[4:])
    with pytest.raises(ValueError):
        read_header(data[:-1])
