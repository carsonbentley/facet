"""Tests for the mosaic arithmetic. Run with: python -m pytest pipeline/mosaic"""

import numpy as np
import pytest

from core import NO_SOURCE, difference_stats, fill_by_priority, overlap_report, seam_report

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
