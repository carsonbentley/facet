"""Tests for the conditions index."""

import json

import pytest

import snapshot_index as index


def entry(moment, folder=None):
    return {"for": moment, "made": "2026-12-20T15:00:00Z", "newestInput": moment, "folder": folder or "x"}


def test_no_index_yet_is_an_empty_one():
    assert index.read(None) == {"format": "facet-conditions-index/1", "made": None, "layers": {}}


def test_an_index_in_another_format_is_refused():
    with pytest.raises(index.IndexRefused):
        index.read(json.dumps({"format": "facet-conditions-index/2", "layers": {}}))


def test_snapshots_are_listed_oldest_first_and_the_old_index_is_left_alone():
    first = index.with_snapshot(index.empty(), "snow-depth", "mm of snow", entry("2026-12-20T06:00:00Z"))
    both = index.with_snapshot(first, "snow-depth", "mm of snow", entry("2026-12-19T06:00:00Z"))
    assert [s["for"] for s in both["layers"]["snow-depth"]["snapshots"]] == [
        "2026-12-19T06:00:00Z",
        "2026-12-20T06:00:00Z",
    ]
    assert both["layers"]["snow-depth"]["unit"] == "mm of snow"
    assert len(first["layers"]["snow-depth"]["snapshots"]) == 1
    assert index.has(both, "snow-depth", "2026-12-19T06:00:00Z")
    assert not index.has(both, "snow-water", "2026-12-19T06:00:00Z")


def test_a_snapshot_goes_in_a_folder_named_by_its_utc_hour():
    assert index.folder_for(index.empty(), "snow-depth", "2026-12-09T06:00:00Z") == "snow-depth/2026/12/09/0600"


def test_a_correction_is_a_new_folder_and_the_entry_is_pointed_at_it():
    moment = "2026-12-20T06:00:00Z"
    held = index.empty()
    folders = []
    for _ in range(3):
        folder = index.folder_for(held, "snow-depth", moment)
        folders.append(folder)
        held = index.with_snapshot(held, "snow-depth", "mm of snow", entry(moment, folder))
    assert folders == [
        "snow-depth/2026/12/20/0600",
        "snow-depth/2026/12/20/0600-r2",
        "snow-depth/2026/12/20/0600-r3",
    ]
    assert [s["folder"] for s in held["layers"]["snow-depth"]["snapshots"]] == [folders[-1]]


def test_an_index_that_would_drop_a_snapshot_is_refused():
    old = index.with_snapshot(index.empty(), "snow-depth", "mm of snow", entry("2026-12-19T06:00:00Z"))
    more = index.with_snapshot(old, "snow-depth", "mm of snow", entry("2026-12-20T06:00:00Z"))
    index.check(old, more)
    index.check(old, old)
    with pytest.raises(index.IndexRefused):
        index.check(more, old)
    with pytest.raises(index.IndexRefused):
        index.check(old, index.empty())


def hours(*moments):
    held = index.with_snapshot(index.empty(), "snow-depth", "mm of snow", entry("2026-11-01T06:00:00Z"))
    for moment in moments:
        held = index.with_snapshot(held, "wind", "m/s", entry(moment))
    return held


def test_old_hours_of_one_layer_leave_the_listing_and_nothing_else_does():
    held = hours("2026-11-20T05:00:00Z", "2026-11-20T06:00:00Z", "2026-12-20T05:00:00Z")
    trimmed = index.without_older(held, "wind", "2026-11-20T06:00:00Z")
    assert [s["for"] for s in trimmed["layers"]["wind"]["snapshots"]] == ["2026-11-20T06:00:00Z", "2026-12-20T05:00:00Z"]
    assert trimmed["layers"]["snow-depth"] == held["layers"]["snow-depth"]
    assert len(held["layers"]["wind"]["snapshots"]) == 3
    assert index.without_older(held, "gusts", "2026-11-20T06:00:00Z") == held


def test_hours_that_were_expected_to_leave_are_not_a_loss():
    held = hours("2026-11-20T05:00:00Z", "2026-11-20T06:00:00Z", "2026-12-20T05:00:00Z")
    trimmed = index.without_older(held, "wind", "2026-11-20T06:00:00Z")
    with pytest.raises(index.IndexRefused):
        index.check(held, trimmed)
    index.check(held, trimmed, leaving={"wind": "2026-11-20T06:00:00Z"})


def test_a_newer_hour_gone_is_still_a_loss_and_so_is_another_layers_old_day():
    held = hours("2026-11-20T05:00:00Z", "2026-11-20T06:00:00Z", "2026-12-20T05:00:00Z")
    leaving = {"wind": "2026-11-20T06:00:00Z"}
    too_many = index.without_older(held, "wind", "2026-12-01T00:00:00Z")
    with pytest.raises(index.IndexRefused, match="1 snapshots of wind"):
        index.check(held, too_many, leaving=leaving)
    no_snow = index.without_older(held, "snow-depth", "2026-12-01T00:00:00Z")
    with pytest.raises(index.IndexRefused, match="snow-depth"):
        index.check(held, no_snow, leaving=leaving)


def test_the_written_index_says_when_it_was_made_and_reads_back():
    held = index.with_snapshot(index.empty(), "new-snow", "x", entry("2026-12-19T06:00:00Z"))
    again = index.read(index.write(held, "2026-12-20T15:31:00Z"))
    assert again["made"] == "2026-12-20T15:31:00Z"
    assert again["layers"] == held["layers"]
