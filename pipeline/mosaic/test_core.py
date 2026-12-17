"""Tests for the mosaic arithmetic. Run with: python -m pytest pipeline/mosaic"""

import numpy as np
import pytest

from core import (
    NO_SOURCE,
    difference_stats,
    fill_by_priority,
    finer,
    in_place_of,
    merge_tallies,
    overlap_report,
    overlap_tallies,
    seam_report,
    tally,
    tally_stats,
)

NAN = np.nan


def layer(rows):
    return np.array(rows, dtype=np.float32)


def test_first_layer_with_data_wins():
    best = layer([[1, NAN, NAN]])
    second = layer([[9, 2, NAN]])
    heights, provenance = fill_by_priority([best, second])
    assert heights[0, 0] == 1 and heights[0, 1] == 2 and np.isnan(heights[0, 2])
    assert provenance.tolist() == [[1, 2, NO_SOURCE]]


def test_nothing_is_blended():
    best = layer([[10, 10, NAN, NAN]])
    second = layer([[20, 20, 20, 20]])
    heights, _ = fill_by_priority([best, second])
    assert heights.tolist() == [[10, 10, 20, 20]]


def test_layers_must_match_in_shape():
    with pytest.raises(ValueError):
        fill_by_priority([layer([[1, 2]]), layer([[1, 2, 3]])])


def test_difference_stats_ignores_missing_and_reports_offset():
    stats = difference_stats(np.array([0.1, 0.1, NAN, 0.1, -0.3]))
    assert stats["samples"] == 4
    assert stats["median"] == 0.1
    assert stats["maxAbs"] == 0.3
    assert difference_stats(np.array([NAN])) is None


def test_overlap_report_finds_an_offset_that_grows_with_height():
    # The second survey sits 0 m high at 2,000 m and 1 m high at 3,000 m, as
    # snow under the flight would look.
    elevation = np.linspace(2000, 3000, 40_000, dtype=np.float32).reshape(200, 200)
    snowy = elevation + (elevation - 2000) / 1000
    report = overlap_report(elevation, snowy)
    medians = [band["median"] for band in report["byElevation"]]
    assert medians == sorted(medians)
    assert medians[0] < 0.2 and medians[-1] > 0.8
    assert overlap_report(layer([[1, NAN]]), layer([[NAN, 1]])) is None


def test_seam_step_is_measured_where_the_layers_overlap():
    # Flat ground. The second survey reads 0.25 m higher and covers the
    # whole row, so the step at the join can be measured.
    best = layer([[100, 100, NAN, NAN]] * 3)
    second = layer([[100.25] * 4] * 3)
    _, provenance = fill_by_priority([best, second])
    (seam,) = seam_report(provenance, [best, second])
    assert seam["between"] == [1, 2]
    assert seam["seamSamples"] == 3 and seam["unmeasured"] == 0
    assert seam["step"]["median"] == 0.25


def test_seam_with_no_overlap_is_counted_as_unmeasured():
    best = layer([[100, 100, NAN, NAN]])
    second = layer([[NAN, NAN, 100, 100]])
    _, provenance = fill_by_priority([best, second])
    (seam,) = seam_report(provenance, [best, second])
    assert seam["unmeasured"] == 1 and seam["step"] is None


def test_a_gap_is_not_a_seam():
    best = layer([[100, NAN, NAN]])
    second = layer([[NAN, NAN, 100]])
    _, provenance = fill_by_priority([best, second])
    assert seam_report(provenance, [best, second]) == []


def test_merged_tallies_give_the_statistics_of_all_the_differences_together():
    random = np.random.default_rng(7)
    # Three pieces with different offsets and spreads, one of them lopsided.
    pieces = [
        random.normal(0.03, 0.08, 4000),
        random.normal(-0.4, 0.5, 900),
        np.abs(random.normal(0, 2.0, 300)),
    ]
    merged = None
    for piece in pieces:
        merged = merge_tallies(merged, tally(piece))
    together, exact = tally_stats(merged), difference_stats(np.concatenate(pieces))
    assert together["samples"] == exact["samples"]
    # Kept exactly.
    assert together["mean"] == pytest.approx(exact["mean"], abs=1e-3)
    assert together["rms"] == pytest.approx(exact["rms"], abs=1e-3)
    assert together["maxAbs"] == exact["maxAbs"]
    # Counted per centimeter.
    assert together["median"] == pytest.approx(exact["median"], abs=0.006)
    assert together["p95Abs"] == pytest.approx(exact["p95Abs"], abs=0.011)


def test_a_tally_survives_missing_values_and_being_alone():
    assert tally(np.array([NAN])) is None
    one = tally(np.array([0.1, NAN, 0.1, -0.3]))
    assert merge_tallies(None, one) == one and merge_tallies(one, None) == one
    assert tally_stats(one)["median"] == 0.1 and tally_stats(one)["maxAbs"] == 0.3


def test_a_difference_too_large_for_the_tally_is_still_counted():
    stats = tally_stats(merge_tallies(tally(np.array([0.0, 0.0, 0.0])), tally(np.array([-75.0]))))
    assert stats["samples"] == 4 and stats["maxAbs"] == 75.0 and stats["median"] == 0.0


def test_overlap_tallies_agree_with_the_overlap_report():
    # Snow under the second flight: no offset low down, one meter up high.
    ground = np.repeat(np.linspace(2000, 3000, 200, dtype=np.float32)[None, :], 60, axis=0)
    snow = np.where(ground >= 2750, 1.0, 0.0).astype(np.float32)
    second = ground + snow
    second[:, :10] = NAN
    tallies, report = overlap_tallies(ground, second), overlap_report(ground, second)
    assert tally_stats(tallies["all"])["samples"] == report["samples"]
    assert tally_stats(tallies["byElevation"]["2750"])["median"] == 1.0
    assert tally_stats(tallies["byElevation"]["2500"])["median"] == 0.0
    assert overlap_tallies(ground, np.full_like(ground, NAN)) is None


def test_a_plane_filled_in_to_a_finer_grid_is_the_same_plane():
    # Heights at the middles of 2 m squares, on a slope of 1 across and 3 down per meter.
    middle_row, middle_column = np.mgrid[0:6, 0:5] * 2 + 1.0
    coarse = (3 * middle_row + middle_column).astype(np.float32)
    fine = finer(coarse, 2)
    row, column = np.mgrid[0:12, 0:10] + 0.5
    inside = (slice(1, -1), slice(1, -1))  # past the outer middles the edge value is held
    assert fine.shape == (12, 10)
    assert np.allclose(fine[inside], (3 * row + column)[inside], atol=1e-4)
    assert fine[0, 0] == coarse[0, 0] and fine[-1, -1] == coarse[-1, -1]


def test_filling_in_does_not_reach_into_a_square_with_no_data():
    coarse = layer([[10, NAN], [10, 20]])
    fine = finer(coarse, 2)
    assert np.isnan(fine[0:2, 2:4]).all()
    assert np.isfinite(fine[0:2, 0:2]).all() and np.isfinite(fine[2:4, :]).all()
    # Beside the empty square the sample leans only on squares that have data.
    # Three of its four squares, weighed 9, 3 and 1 parts of 16; the empty one's 3 parts are dropped.
    assert fine[1, 1] == pytest.approx((9 * 10 + 3 * 10 + 1 * 20) / 13)


def test_the_same_grid_is_returned_for_a_factor_of_one():
    coarse = layer([[1, NAN], [3, 4]])
    assert np.array_equal(finer(coarse, 1), coarse, equal_nan=True)


def test_a_replacement_stands_in_only_on_marked_samples_the_target_supplies():
    newer = layer([[1, NAN, NAN, NAN]])
    snowy = layer([[5, 5, 5, 5]])  # the target: layer 1
    older = layer([[7, 7, NAN, 7]])
    marked = np.array([[True, True, True, False]])
    stand_in = in_place_of([newer, snowy], 1, older, marked)
    # Sample 0 is marked but the newer layer supplies it. Sample 2 is marked
    # but the older survey has nothing there. Sample 3 is not marked.
    assert np.array_equal(stand_in, layer([[NAN, 7, NAN, NAN]]), equal_nan=True)
    heights, provenance = fill_by_priority([stand_in, newer, snowy])
    assert heights.tolist() == [[1, 7, 5, 5]]
    assert provenance.tolist() == [[2, 1, 3, 3]]
