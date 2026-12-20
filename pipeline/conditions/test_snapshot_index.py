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


def test_the_written_index_says_when_it_was_made_and_reads_back():
    held = index.with_snapshot(index.empty(), "new-snow", "x", entry("2026-12-19T06:00:00Z"))
    again = index.read(index.write(held, "2026-12-20T15:31:00Z"))
    assert again["made"] == "2026-12-20T15:31:00Z"
    assert again["layers"] == held["layers"]
