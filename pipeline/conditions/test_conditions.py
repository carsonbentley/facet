"""Tests for the conditions job. No network: SNODAS and SNOTEL are stand-ins."""

import json
from datetime import date, datetime, timezone
from pathlib import Path

import brotli
import pytest

import conditions
import fake_snodas
import snapshot_grid as grid
import snapshot_index as index

NOW = datetime(2026, 12, 20, 15, 31, tzinfo=timezone.utc)
STATIONS = {
    "snotel": [
        {"triplet": "1308:UT:SNTL", "name": "Atwater", "elevation": 2667, "latitude": 40.59124, "longitude": -111.63775}
    ]
}
SNOTEL_ANSWER = json.dumps(
    [
        {
            "stationTriplet": "1308:UT:SNTL",
            "data": [{"stationElement": {"elementCode": "SNWD"}, "values": [{"date": "2026-12-19 22:00", "value": 20}]}],
        }
    ]
)


def quiet(*_):
    pass


class Source:
    """SNODAS with only the days it is given, counting what it is asked for."""

    def __init__(self, posted, broken=()):
        self.posted, self.broken, self.asked = set(posted), set(broken), []

    def __call__(self, url: str, target: Path) -> bool:
        day = datetime.strptime(url[-12:-4], "%Y%m%d").date()
        self.asked.append(day)
        if day in self.broken:
            target.write_text("<html>Bad gateway</html>")
            return True
        if day not in self.posted:
            return False
        fake_snodas.day_of(target, day)
        return True


def snotel(url):
    return SNOTEL_ANSWER


def make(out, old, days, source, **options):
    return conditions.run(out, old, days, NOW, stations=STATIONS, download=source, fetch=snotel, say=quiet, **options)


def test_a_day_becomes_two_files_for_each_layer_and_the_index_names_them(tmp_path):
    made = make(tmp_path, index.empty(), [date(2026, 12, 20)], Source([date(2026, 12, 20)]))
    assert made == 1
    written = sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*") if p.is_file())
    assert written == [
        "index.json",
        "new-snow/2026/12/20/0600/grid.bin",
        "new-snow/2026/12/20/0600/snapshot.json",
        "snow-depth/2026/12/20/0600/grid.bin",
        "snow-depth/2026/12/20/0600/snapshot.json",
        "snow-water/2026/12/20/0600/grid.bin",
        "snow-water/2026/12/20/0600/snapshot.json",
    ]
    held = index.read((tmp_path / "index.json").read_text())
    assert held["made"] == "2026-12-20T15:31:00Z"
    assert held["layers"]["snow-depth"] == {
        "unit": "mm of snow",
        "snapshots": [
            {
                "for": "2026-12-20T06:00:00Z",
                "made": "2026-12-20T15:31:00Z",
                "newestInput": "2026-12-20T06:00:00Z",
                "folder": "snow-depth/2026/12/20/0600",
            }
        ],
    }


def test_the_grid_holds_the_source_on_the_box_grid(tmp_path):
    make(tmp_path, index.empty(), [date(2026, 12, 20)], Source([date(2026, 12, 20)]))
    stored = grid.unpack(brotli.decompress((tmp_path / "snow-depth/2026/12/20/0600/grid.bin").read_bytes()))
    assert stored.shape == (247, 97)
    assert (stored == 500).all()
    about = json.loads((tmp_path / "snow-water/2026/12/20/0600/snapshot.json").read_text())
    assert about["format"] == "facet-conditions-snapshot/1"
    assert (about["least"], about["greatest"], about["withoutValue"]) == (120, 120, 0)
    assert about["grid"] == {"crs": "EPSG:26912", "west": 418000, "north": 4588000, "spacing": 500, "columns": 97, "rows": 247}
    assert about["source"]["file"] == "SNODAS_20261220.tar" and "doi.org" in about["source"]["cite"]
    assert "siteCheck" not in about


def test_the_depth_snapshot_carries_the_check_against_the_sites(tmp_path):
    make(tmp_path, index.empty(), [date(2026, 12, 20)], Source([date(2026, 12, 20)]))
    check = json.loads((tmp_path / "snow-depth/2026/12/20/0600/snapshot.json").read_text())["siteCheck"]
    assert check["sites"][0]["grid"] == 500 and check["sites"][0]["site"] == 508
    assert check["meanGridLessSite"] == -8


def test_a_day_the_index_lists_is_not_fetched_again_and_nothing_is_written(tmp_path):
    day = date(2026, 12, 20)
    make(tmp_path / "first", index.empty(), [day], Source([day]))
    held = index.read((tmp_path / "first/index.json").read_text())
    source = Source([day])
    assert make(tmp_path / "second", held, [day], source) == 0
    assert source.asked == [] and not (tmp_path / "second").exists()


def test_a_day_not_posted_yet_is_a_gap_and_not_a_failure(tmp_path):
    days = [date(2026, 12, 19), date(2026, 12, 20)]
    made = make(tmp_path, index.empty(), days, Source([date(2026, 12, 19)]))
    assert made == 1
    listed = index.read((tmp_path / "index.json").read_text())["layers"]["snow-depth"]["snapshots"]
    assert [s["for"] for s in listed] == ["2026-12-19T06:00:00Z"]


def test_a_broken_file_or_a_dead_server_is_a_gap_too(tmp_path):
    day = date(2026, 12, 20)
    assert make(tmp_path / "a", index.empty(), [day], Source([], broken=[day])) == 0

    def dead(url, target):
        raise TimeoutError("timed out")

    assert make(tmp_path / "b", index.empty(), [day], dead) == 0
    assert not (tmp_path / "a/index.json").exists() and not (tmp_path / "b").exists()


def test_snotel_being_down_does_not_hold_the_snapshot_back(tmp_path):
    def down(url):
        raise TimeoutError("timed out")

    day = date(2026, 12, 20)
    made = conditions.run(tmp_path, index.empty(), [day], NOW, stations=STATIONS, download=Source([day]), fetch=down, say=quiet)
    assert made == 1
    assert "siteCheck" not in json.loads((tmp_path / "snow-depth/2026/12/20/0600/snapshot.json").read_text())


def test_a_day_made_again_goes_to_a_new_folder(tmp_path):
    day = date(2026, 12, 20)
    make(tmp_path / "first", index.empty(), [day], Source([day]))
    held = index.read((tmp_path / "first/index.json").read_text())
    assert make(tmp_path / "second", held, [day], Source([day]), remake=True) == 1
    assert (tmp_path / "second/snow-depth/2026/12/20/0600-r2/grid.bin").exists()
    again = index.read((tmp_path / "second/index.json").read_text())
    assert [s["folder"] for s in again["layers"]["snow-depth"]["snapshots"]] == ["snow-depth/2026/12/20/0600-r2"]


def test_days_are_added_to_what_the_index_already_lists(tmp_path):
    make(tmp_path / "first", index.empty(), [date(2026, 12, 19)], Source([date(2026, 12, 19)]))
    held = index.read((tmp_path / "first/index.json").read_text())
    source = Source([date(2026, 12, 19), date(2026, 12, 20)])
    make(tmp_path / "second", held, [date(2026, 12, 19), date(2026, 12, 20)], source)
    assert source.asked == [date(2026, 12, 20)]
    listed = index.read((tmp_path / "second/index.json").read_text())["layers"]["new-snow"]["snapshots"]
    assert [s["for"] for s in listed] == ["2026-12-19T06:00:00Z", "2026-12-20T06:00:00Z"]
    # Only the new day's folders are in the folder to upload.
    assert not (tmp_path / "second/new-snow/2026/12/19").exists()


def test_an_index_that_lost_a_day_is_never_written(tmp_path, monkeypatch):
    held = index.with_snapshot(
        index.empty(),
        "snow-depth",
        "mm of snow",
        {"for": "2026-12-01T06:00:00Z", "made": "x", "newestInput": "x", "folder": "snow-depth/2026/12/01/0600"},
    )
    monkeypatch.setattr(index, "with_snapshot", lambda held, layer, unit, entry: index.empty())
    with pytest.raises(index.IndexRefused):
        make(tmp_path, held, [date(2026, 12, 20)], Source([date(2026, 12, 20)]))
    assert not (tmp_path / "index.json").exists()
