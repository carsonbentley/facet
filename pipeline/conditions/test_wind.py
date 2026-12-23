"""Tests for the hourly wind of the conditions job. No network and no GRIB library."""

import json
from datetime import date, datetime, timedelta, timezone

import brotli
import numpy as np
import pytest

import conditions
import hrrr
import snapshot_grid as grid
import snapshot_index as index
import wind
from test_conditions import STATIONS, Source, quiet, snotel
from test_hrrr import KEYS, URL, flat

NOW = datetime(2026, 12, 23, 19, 50, 12, tzinfo=timezone.utc)
LAST = datetime(2026, 12, 23, 19, tzinfo=timezone.utc)


def at(hours_before_last: int) -> datetime:
    return LAST - timedelta(hours=hours_before_last)


class Model:
    """The archive as a reader sees it: the hours it holds, counting what it is asked for."""

    def __init__(self, held, broken=()):
        self.held, self.broken, self.asked = set(held), set(broken), []

    def __call__(self, when):
        self.asked.append(when)
        if when in self.broken:
            raise OSError("connection reset by peer")
        if when not in self.held:
            return None
        # A wind up the model's grid, a metre a second for each hour of the day, and a gust of twice that.
        return hrrr.Hour(flat(0.0), flat(float(when.hour)), flat(2.0 * when.hour), dict(KEYS), hrrr.url_of(when))


def make(out, old, model, now=NOW, days=(), **options):
    return conditions.run(
        out, old, list(days), now, stations=STATIONS, download=Source([]), fetch=snotel, read_hour=model, say=quiet, **options
    )


def listed(held):
    return [s["for"] for s in held["layers"]["wind"]["snapshots"]]


def test_a_run_looks_at_the_last_two_days_of_whole_hours():
    hours = wind.hours_to_look_at(NOW)
    assert len(hours) == 48 and hours == sorted(hours)
    assert hours[-1] == LAST and hours[0] == datetime(2026, 12, 21, 20, tzinfo=timezone.utc)


def test_an_hour_becomes_one_folder_of_two_files_and_the_index_names_it(tmp_path):
    assert make(tmp_path, index.empty(), Model([at(1)])) == 1
    written = sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*") if p.is_file())
    assert written == ["index.json", "wind/2026/12/23/1800/grid.bin", "wind/2026/12/23/1800/snapshot.json"]
    held = index.read((tmp_path / "index.json").read_text())
    assert held["made"] == "2026-12-23T19:50:12Z"
    assert held["layers"]["wind"] == {
        "unit": "m/s",
        "snapshots": [
            {
                "for": "2026-12-23T18:00:00Z",
                "made": "2026-12-23T19:50:12Z",
                "newestInput": "2026-12-23T18:00:00Z",
                "folder": "wind/2026/12/23/1800",
            }
        ],
    }


def test_the_file_holds_the_two_parts_and_the_gust_in_tenths_on_the_terrains_grid(tmp_path):
    make(tmp_path, index.empty(), Model([at(1)]))
    grids = grid.unpack_many(brotli.decompress((tmp_path / "wind/2026/12/23/1800/grid.bin").read_bytes()))
    assert [g.shape for g in grids] == [(247, 97)] * 3
    east, north, gust = wind.from_stored(grids)
    # 18 m/s up the model's grid: the same speed on the terrain's, turned 8.4 degrees to the west.
    assert np.abs(np.hypot(east, north) - 18.0).max() < 0.08
    assert east[123, 48] == pytest.approx(-2.6, abs=0.05) and north[123, 48] == pytest.approx(17.8, abs=0.05)
    assert (grids[2] == 360).all() and np.allclose(gust, 36.0)
    # A part to the west is stored under 30,000 and one to the north over it.
    assert grids[0].max() < 30_000 < grids[1].min()


def test_the_description_names_the_model_run_and_each_grid(tmp_path):
    make(tmp_path, index.empty(), Model([at(1)]))
    about = json.loads((tmp_path / "wind/2026/12/23/1800/snapshot.json").read_text())
    assert about["format"] == "facet-conditions-snapshot/1" and about["layer"] == "wind"
    assert (about["for"], about["newestInput"], about["made"]) == (
        "2026-12-23T18:00:00Z",
        "2026-12-23T18:00:00Z",
        "2026-12-23T19:50:12Z",
    )
    assert about["grid"] == {"crs": "EPSG:26912", "west": 418000, "north": 4588000, "spacing": 500, "columns": 97, "rows": 247}
    assert (about["unit"], about["unitSize"]) == ("m/s", 0.1)
    assert [(g["name"], g["added"]) for g in about["grids"]] == [("east", 30000), ("north", 30000), ("gust", 0)]
    assert about["grids"][2] == {"name": "gust", "added": 0, "least": 360, "greatest": 360, "withoutValue": 0}
    assert -27 <= about["grids"][0]["least"] <= about["grids"][0]["greatest"] <= -25
    source = about["source"]
    assert (source["name"], source["run"], source["forecastHour"]) == ("HRRR", "2026-12-23T18:00:00Z", 0)
    assert source["url"] == URL.replace("t17z", "t18z") and source["file"] == "hrrr.t18z.wrfsfcf00.grib2"
    assert "noaa-hrrr" in source["cite"]


def test_a_late_run_catches_up_on_every_hour_it_missed(tmp_path):
    make(tmp_path / "first", index.empty(), Model([at(5)]))
    held = index.read((tmp_path / "first/index.json").read_text())
    model = Model([at(h) for h in range(1, 6)])
    assert make(tmp_path / "second", held, model) == 4
    assert at(5) not in model.asked and len(model.asked) == 47
    again = index.read((tmp_path / "second/index.json").read_text())
    assert listed(again) == [wind.stamp(at(h)) for h in (5, 4, 3, 2, 1)]
    # Only the new hours' folders are in the folder to upload.
    assert not (tmp_path / "second/wind/2026/12/23/1400").exists()


def test_an_hour_the_archive_lacks_or_cannot_give_is_a_gap_and_the_rest_go_out(tmp_path):
    made = make(tmp_path, index.empty(), Model([at(3), at(1)], broken=[at(2)]))
    assert made == 2
    assert listed(index.read((tmp_path / "index.json").read_text())) == [wind.stamp(at(3)), wind.stamp(at(1))]


def test_a_gap_is_tried_again_for_two_days_and_then_left(tmp_path):
    model = Model([])
    make(tmp_path, index.empty(), model, now=NOW + timedelta(hours=47))
    assert LAST in model.asked
    model = Model([])
    make(tmp_path, index.empty(), model, now=NOW + timedelta(hours=48))
    assert LAST not in model.asked


def test_with_no_new_hour_nothing_is_written(tmp_path):
    assert make(tmp_path, index.empty(), Model([])) == 0
    assert not tmp_path.exists() or not any(tmp_path.iterdir())


def test_whatever_the_model_does_the_snow_still_goes_out(tmp_path):
    def falls_over(when):
        raise RuntimeError("ecCodes could not be loaded")

    day = date(2026, 12, 23)
    made = conditions.run(
        tmp_path, index.empty(), [day], NOW, stations=STATIONS, download=Source([day]), fetch=snotel, read_hour=falls_over, say=quiet
    )
    assert made == 1
    held = index.read((tmp_path / "index.json").read_text())
    assert "wind" not in held["layers"] and len(held["layers"]["snow-depth"]["snapshots"]) == 1


def test_snow_and_wind_of_one_run_share_one_index(tmp_path):
    day = date(2026, 12, 23)
    made = conditions.run(
        tmp_path, index.empty(), [day], NOW, stations=STATIONS, download=Source([day]), fetch=snotel, read_hour=Model([at(1)]), say=quiet
    )
    assert made == 2
    held = index.read((tmp_path / "index.json").read_text())
    assert sorted(held["layers"]) == ["new-snow", "snow-depth", "snow-water", "wind"]


def old_index(*moments):
    held = index.with_snapshot(
        index.empty(), "snow-depth", "mm of snow", {"for": "2026-10-01T06:00:00Z", "made": "x", "newestInput": "x", "folder": "s"}
    )
    for moment in moments:
        held = index.with_snapshot(held, "wind", "m/s", {"for": moment, "made": "x", "newestInput": moment, "folder": "w"})
    return held


def test_hours_more_than_thirty_days_old_leave_the_index_and_snow_never_does(tmp_path):
    held = old_index("2026-11-23T18:00:00Z", "2026-11-23T19:00:00Z", "2026-12-20T00:00:00Z")
    assert make(tmp_path, held, Model([at(1)])) == 1
    again = index.read((tmp_path / "index.json").read_text())
    assert listed(again) == ["2026-11-23T19:00:00Z", "2026-12-20T00:00:00Z", "2026-12-23T18:00:00Z"]
    assert [s["for"] for s in again["layers"]["snow-depth"]["snapshots"]] == ["2026-10-01T06:00:00Z"]
    # The old hour's folder is not touched: nothing here deletes.
    assert not (tmp_path / "w").exists()


def test_an_index_that_lost_a_newer_hour_is_never_written(tmp_path, monkeypatch):
    held = old_index("2026-11-23T18:00:00Z", "2026-12-20T00:00:00Z")
    real = index.without_older
    # A fault that drops three days too many.
    monkeypatch.setattr(index, "without_older", lambda held, layer, oldest: real(held, layer, "2026-12-21T00:00:00Z"))
    with pytest.raises(index.IndexRefused):
        make(tmp_path, held, Model([at(1)]))
    assert not (tmp_path / "index.json").exists()


def test_numbers_too_big_for_the_file_are_refused_and_not_wrapped():
    with pytest.raises(ValueError):
        wind.stored_grids(np.full((2, 2), 4000.0), np.zeros((2, 2)), np.zeros((2, 2)))
    stored = wind.stored_grids(np.full((2, 2), -12.34), np.full((2, 2), 0.04), np.full((2, 2), np.nan))
    assert stored[0][0, 0] == 29_877 and stored[1][0, 0] == 30_000 and stored[2][0, 0] == grid.NO_VALUE
    assert np.isnan(wind.from_stored(stored)[2]).all()
