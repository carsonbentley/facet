"""Tests for the conditions job. No network: SNODAS and SNOTEL are stand-ins."""

import io
import json
import urllib.error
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


def days_of_october(first, last):
    return [date(2026, 10, day) for day in range(first, last + 1)]


def test_filling_in_makes_the_oldest_days_first_and_stops_at_its_allowance(tmp_path):
    days = days_of_october(1, 8)
    source = Source(days)
    made = make(tmp_path, index.empty(), days, source, most=3)
    assert made == 3
    assert source.asked == days_of_october(1, 3)
    held = index.read((tmp_path / "index.json").read_text())
    assert [entry["for"][:10] for entry in held["layers"]["snow-depth"]["snapshots"]] == [
        "2026-10-01",
        "2026-10-02",
        "2026-10-03",
    ]
    assert conditions.lacking(held, days) == days_of_october(4, 8)


def test_the_same_command_again_goes_on_where_the_last_one_stopped(tmp_path):
    days = days_of_october(1, 5)
    make(tmp_path / "first", index.empty(), days, Source(days), most=2)
    held = index.read((tmp_path / "first" / "index.json").read_text())
    source = Source(days)
    assert make(tmp_path / "second", held, days, source, most=2) == 2
    assert source.asked == days_of_october(3, 4)
    after = index.read((tmp_path / "second" / "index.json").read_text())
    assert conditions.lacking(after, days) == [date(2026, 10, 5)]


def test_a_day_the_source_does_not_have_does_not_use_up_a_run(tmp_path):
    days = days_of_october(1, 6)
    source = Source([date(2026, 10, 2), date(2026, 10, 4), date(2026, 10, 5), date(2026, 10, 6)], broken=[date(2026, 10, 4)])
    made = make(tmp_path, index.empty(), days, source, most=2)
    assert made == 2
    assert source.asked == days_of_october(1, 5)
    held = index.read((tmp_path / "index.json").read_text())
    assert [entry["for"][:10] for entry in held["layers"]["new-snow"]["snapshots"]] == ["2026-10-02", "2026-10-05"]


def test_days_filled_in_behind_newer_ones_are_listed_in_order(tmp_path):
    make(tmp_path / "first", index.empty(), [date(2026, 12, 20)], Source([date(2026, 12, 20)]))
    held = index.read((tmp_path / "first" / "index.json").read_text())
    days = conditions.days_since(date(2026, 12, 18), NOW.date())
    assert days == [date(2026, 12, 18), date(2026, 12, 19), date(2026, 12, 20)]
    make(tmp_path / "second", held, days, Source(days), most=10)
    after = index.read((tmp_path / "second" / "index.json").read_text())
    for layer in after["layers"].values():
        assert [entry["for"][:10] for entry in layer["snapshots"]] == ["2026-12-18", "2026-12-19", "2026-12-20"]
    # The day that was there was not made again.
    assert not (tmp_path / "second" / "snow-depth" / "2026" / "12" / "20").exists()


class Answers:
    """A stand-in for urlopen that fails as it is told, then answers."""

    def __init__(self, failures):
        self.failures, self.asked = list(failures), 0

    def __call__(self, request, timeout):
        self.asked += 1
        if self.failures:
            raise self.failures.pop(0)
        return io.BytesIO(b"[]")


def server_error(code):
    return urllib.error.HTTPError("https://example.test", code, "no", None, None)


def test_snotel_is_asked_again_when_its_service_fails(monkeypatch):
    answers = Answers([server_error(500), TimeoutError("slow")])
    monkeypatch.setattr(conditions.urllib.request, "urlopen", answers)
    monkeypatch.setattr(conditions.time, "sleep", lambda seconds: None)
    assert conditions.fetch_text("https://example.test") == "[]"
    assert answers.asked == 3


def test_three_failures_are_a_failure_and_a_wrong_question_is_not_asked_twice(monkeypatch):
    monkeypatch.setattr(conditions.time, "sleep", lambda seconds: None)
    answers = Answers([server_error(500)] * 3)
    monkeypatch.setattr(conditions.urllib.request, "urlopen", answers)
    with pytest.raises(OSError):
        conditions.fetch_text("https://example.test")
    assert answers.asked == 3
    answers = Answers([server_error(400)] * 3)
    monkeypatch.setattr(conditions.urllib.request, "urlopen", answers)
    with pytest.raises(urllib.error.HTTPError):
        conditions.fetch_text("https://example.test")
    assert answers.asked == 1
