"""Tests for the daily summary of the wind. No network: the published hours are made here."""

import json
from datetime import datetime, timedelta, timezone

import brotli
import numpy as np
import pytest

import snapshot_grid as grid
import snapshot_index as index
import wind
import wind_day
from test_conditions import quiet

DAY = datetime(2026, 12, 26, 6, tzinfo=timezone.utc)
SOON_AFTER = DAY + timedelta(hours=1, minutes=25)
SHAPE = (247, 97)


def flat(value: float) -> np.ndarray:
    return np.full(SHAPE, value)


def hour_bytes(east: float, north: float, gust: float) -> bytes:
    return grid.compress(grid.pack_many(wind.stored_grids(flat(east), flat(north), flat(gust))))


class Published:
    """The bucket as the job reads it: the hours it holds, and an index that lists them."""

    def __init__(self, hours: dict):
        self.files, self.asked, self.index = {}, [], index.empty()
        for when, parts in hours.items():
            moment = wind.stamp(when)
            folder = index.folder_for(self.index, wind.LAYER, moment)
            self.files[folder] = hour_bytes(*parts)
            entry = {"for": moment, "made": moment, "newestInput": moment, "folder": folder}
            self.index = index.with_snapshot(self.index, wind.LAYER, wind.UNIT, entry)

    def __call__(self, folder: str) -> bytes:
        self.asked.append(folder)
        if folder not in self.files:
            raise OSError("no such file")
        return self.files[folder]


def whole_day(parts=lambda hour: (3.0, 4.0, 9.0), day=DAY, without=()):
    return {hour: parts(hour) for hour in wind_day.hours_of(day) if hour not in without}


def read_summary(out, folder="wind-day/2026/12/26/0600"):
    grids = grid.unpack_many(brotli.decompress((out / folder / "grid.bin").read_bytes()))
    return grids, json.loads((out / folder / "snapshot.json").read_text())


def test_a_summary_is_for_the_24_hours_that_end_with_six_utc():
    hours = wind_day.hours_of(DAY)
    assert len(hours) == 24 and hours[0] == datetime(2026, 12, 25, 7, tzinfo=timezone.utc) and hours[-1] == DAY
    assert {wind_day.day_of(hour) for hour in hours} == {DAY}
    assert wind_day.day_of(DAY + timedelta(hours=1)) == DAY + timedelta(days=1)


def test_the_means_and_the_strongest_gust_of_a_day():
    # Half the day 6 m/s to the east, half 6 m/s to the west, with one gust of 20.
    hours = [[flat(6.0 if n % 2 else -6.0), flat(0.0), flat(20.0 if n == 5 else 8.0)] for n in range(24)]
    east, north, speed, gust = wind_day.summarize(hours)
    assert np.allclose(east, 0.0) and np.allclose(north, 0.0)
    assert np.allclose(speed, 6.0)
    assert np.allclose(gust, 20.0)


def test_a_sample_without_a_value_in_an_hour_is_left_out_of_that_samples_means():
    first = [flat(2.0), flat(0.0), flat(5.0)]
    second = [flat(4.0), flat(0.0), flat(7.0)]
    for part in second:
        part[0, 0] = np.nan
    nothing = [flat(np.nan), flat(np.nan), flat(np.nan)]
    east, _, speed, gust = wind_day.summarize([first, second])
    assert east[0, 0] == 2.0 and speed[0, 0] == 2.0 and gust[0, 0] == 5.0
    assert east[1, 1] == 3.0 and gust[1, 1] == 7.0
    assert all(np.isnan(part).all() for part in wind_day.summarize([nothing, nothing]))


def test_a_whole_day_becomes_one_folder_of_two_files_and_the_index_names_it(tmp_path):
    bucket = Published(whole_day())
    new, made = wind_day.make_days(tmp_path, bucket.index, SOON_AFTER, bucket, say=quiet)
    assert made == 1 and len(bucket.asked) == 24
    assert sorted(p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*") if p.is_file()) == [
        "wind-day/2026/12/26/0600/grid.bin",
        "wind-day/2026/12/26/0600/snapshot.json",
    ]
    assert new["layers"]["wind-day"] == {
        "unit": "m/s",
        "snapshots": [
            {
                "for": "2026-12-26T06:00:00Z",
                "made": "2026-12-26T07:25:00Z",
                "newestInput": "2026-12-26T06:00:00Z",
                "folder": "wind-day/2026/12/26/0600",
            }
        ],
    }
    # The hours are still listed: a summary takes nothing out of the index.
    index.check(bucket.index, new)

    grids, about = read_summary(tmp_path)
    assert [g.shape for g in grids] == [SHAPE] * 4
    assert (grids[0] == 30_030).all() and (grids[1] == 30_040).all()
    assert (grids[2] == 50).all() and (grids[3] == 90).all()
    assert about["layer"] == "wind-day" and about["format"] == "facet-conditions-snapshot/1"
    assert [(g["name"], g["added"], g["greatest"]) for g in about["grids"]] == [
        ("east", 30_000, 30),
        ("north", 30_000, 40),
        ("speed", 0, 50),
        ("gust", 0, 90),
    ]
    assert about["hours"] == {
        "from": "2026-12-25T07:00:00Z",
        "to": "2026-12-26T06:00:00Z",
        "of": 24,
        "in": 24,
        "lacking": [],
    }
    assert "stationCheck" not in about


def test_a_day_with_hours_missing_waits_a_day_and_is_then_made_from_the_hours_there_are(tmp_path):
    gone = [DAY - timedelta(hours=3), DAY - timedelta(hours=2)]
    bucket = Published(whole_day(without=gone))
    assert wind_day.make_days(tmp_path, bucket.index, SOON_AFTER, bucket, say=quiet) == (bucket.index, 0)
    assert wind_day.make_days(tmp_path, bucket.index, DAY + timedelta(hours=23, minutes=59), bucket, say=quiet)[1] == 0
    assert not bucket.asked

    _, made = wind_day.make_days(tmp_path, bucket.index, DAY + timedelta(days=1), bucket, say=quiet)
    assert made == 1
    _, about = read_summary(tmp_path)
    assert about["hours"]["in"] == 22
    assert about["hours"]["lacking"] == ["2026-12-26T03:00:00Z", "2026-12-26T04:00:00Z"]
    assert about["newestInput"] == "2026-12-26T06:00:00Z"


def test_a_summary_is_made_once(tmp_path):
    bucket = Published(whole_day())
    new, _ = wind_day.make_days(tmp_path, bucket.index, SOON_AFTER, bucket, say=quiet)
    assert wind_day.make_days(tmp_path, new, SOON_AFTER + timedelta(hours=1), bucket, say=quiet) == (new, 0)


def test_the_day_still_going_and_a_day_with_no_hour_get_none(tmp_path):
    # The hours of the day that ends tomorrow morning, so far.
    bucket = Published({DAY + timedelta(hours=back): (1.0, 1.0, 2.0) for back in (1, 2)})
    assert wind_day.days_to_make(bucket.index, SOON_AFTER + timedelta(hours=1)) == []
    assert wind_day.days_to_make(index.empty(), SOON_AFTER) == []


def test_missed_days_are_made_oldest_first_and_only_a_few_a_run(tmp_path):
    hours = {}
    for back in range(5):
        hours.update(whole_day(day=DAY - timedelta(days=back)))
    bucket = Published(hours)
    assert len(wind_day.days_to_make(bucket.index, SOON_AFTER)) == 5
    new, made = wind_day.make_days(tmp_path, bucket.index, SOON_AFTER, bucket, say=quiet)
    assert made == wind_day.MOST_A_RUN == 3
    assert [s["for"][:10] for s in new["layers"]["wind-day"]["snapshots"]] == ["2026-12-22", "2026-12-23", "2026-12-24"]
    new, made = wind_day.make_days(tmp_path, new, SOON_AFTER, bucket, say=quiet)
    assert made == 2 and len(new["layers"]["wind-day"]["snapshots"]) == 5


def test_an_hour_made_by_this_run_is_read_from_the_disk(tmp_path):
    bucket = Published(whole_day())
    newest = bucket.index["layers"]["wind"]["snapshots"][-1]["folder"]
    (tmp_path / newest).mkdir(parents=True)
    (tmp_path / newest / "grid.bin").write_bytes(bucket.files.pop(newest))
    _, made = wind_day.make_days(tmp_path, bucket.index, SOON_AFTER, bucket, say=quiet)
    assert made == 1 and len(bucket.asked) == 23 and newest not in bucket.asked


def test_a_day_whose_hours_cannot_be_read_is_left_for_the_next_run(tmp_path):
    bucket = Published(whole_day())
    lost = bucket.index["layers"]["wind"]["snapshots"][4]["folder"]
    kept = bucket.files.pop(lost)
    said = []
    new, made = wind_day.make_days(tmp_path, bucket.index, SOON_AFTER, bucket, say=said.append)
    assert (new, made) == (bucket.index, 0) and not list(tmp_path.rglob("grid.bin"))
    assert "Left for the next run" in said[-1]
    bucket.files[lost] = kept
    assert wind_day.make_days(tmp_path, bucket.index, SOON_AFTER, bucket, say=quiet)[1] == 1


def test_an_hour_is_read_whether_or_not_it_has_been_through_brotli():
    packed = grid.pack_many(wind.stored_grids(flat(-2.0), flat(1.5), flat(6.0)))
    for data in (packed, brotli.compress(packed)):
        east, north, gust = wind_day.decode(data)
        assert np.allclose(east, -2.0) and np.allclose(north, 1.5) and np.allclose(gust, 6.0)
    with pytest.raises(ValueError):
        wind_day.decode(grid.pack_many([np.zeros(SHAPE, dtype=np.uint16)]))


def test_the_check_against_the_stations_is_given_the_hours_and_written_down(tmp_path):
    bucket = Published(whole_day())
    seen = {}

    def check(hours):
        seen.update(hours)
        return {"compared": 3}

    wind_day.make_days(tmp_path, bucket.index, SOON_AFTER, bucket, check, say=quiet)
    assert sorted(seen) == wind_day.hours_of(DAY) and np.allclose(seen[DAY][1], 4.0)
    assert read_summary(tmp_path)[1]["stationCheck"] == {"compared": 3}


# The job as a whole: hours of wind and their summaries in one run.


def run_job(out, old, model, read_grid, **options):
    import conditions
    from test_conditions import STATIONS, Source, snotel
    from test_wind import NOW

    return conditions.run(
        out, old, [], NOW, stations=STATIONS, download=Source([]), fetch=snotel, read_hour=model, read_grid=read_grid,
        say=quiet, **options
    )


def nothing_published(folder):
    raise OSError(f"{folder} is not in the bucket")


def test_a_run_makes_the_hours_and_then_the_summaries_they_complete(tmp_path):
    from test_wind import Model, at

    # 19:50 UTC on the 23rd, from an empty index: 48 hours back to 20:00 on the 21st.
    assert run_job(tmp_path, index.empty(), Model([at(back) for back in range(48)]), nothing_published) == 48 + 2
    held = index.read((tmp_path / "index.json").read_text())
    assert len(held["layers"]["wind"]["snapshots"]) == 48
    assert [s["for"] for s in held["layers"]["wind-day"]["snapshots"]] == ["2026-12-22T06:00:00Z", "2026-12-23T06:00:00Z"]
    # The 22nd has only the hours since 20:00 on the 21st, and is more than a day old.
    assert read_summary(tmp_path, "wind-day/2026/12/22/0600")[1]["hours"]["in"] == 11
    grids, about = read_summary(tmp_path, "wind-day/2026/12/23/0600")
    assert about["hours"]["in"] == 24 and "stationCheck" not in about
    # The made-up model blows a metre a second for each hour of the day, with a gust of twice that.
    assert about["grids"][2]["greatest"] == round(10 * sum(range(24)) / 24) and about["grids"][3]["greatest"] == 460
    assert not (tmp_path / "wind-day/2026/12/24").exists()


def test_a_later_run_reads_the_hours_from_the_bucket_and_writes_only_the_summary(tmp_path):
    from test_wind import Model, at

    first = tmp_path / "first"
    # The hours up to 05:00 on the 23rd are published, and the summary of the 22nd with them.
    run_job(first, index.empty(), Model([at(back) for back in range(14, 48)]), nothing_published)
    held = index.read((first / "index.json").read_text())
    assert [s["for"][:10] for s in held["layers"]["wind-day"]["snapshots"]] == ["2026-12-22"]

    asked = []

    def from_bucket(folder):
        asked.append(folder)
        return (first / folder / "grid.bin").read_bytes()

    second = tmp_path / "second"
    assert run_job(second, held, Model([at(13)]), from_bucket) == 1 + 1
    assert len(asked) == 23 and "wind/2026/12/23/0600" not in asked
    assert sorted(p.relative_to(second).as_posix() for p in second.rglob("*") if p.is_file()) == [
        "index.json",
        "wind-day/2026/12/23/0600/grid.bin",
        "wind-day/2026/12/23/0600/snapshot.json",
        "wind/2026/12/23/0600/grid.bin",
        "wind/2026/12/23/0600/snapshot.json",
    ]


def test_a_summary_alone_is_enough_to_write_the_index(tmp_path):
    from test_wind import Model, at

    first = tmp_path / "first"
    run_job(first, index.empty(), Model([at(back) for back in range(48)]), nothing_published)
    held = index.read((first / "index.json").read_text())
    # As if the summary of the 23rd had not been made: every hour is listed and none is new.
    held["layers"]["wind-day"]["snapshots"].pop()
    second = tmp_path / "second"
    made = run_job(second, held, Model([]), lambda folder: (first / folder / "grid.bin").read_bytes())
    assert made == 1
    assert len(index.read((second / "index.json").read_text())["layers"]["wind-day"]["snapshots"]) == 2


def test_the_job_asks_the_stations_once_a_summary(tmp_path):
    from test_station_wind import BALDY, answer, reading
    from test_wind import Model, at

    asked = []

    def service(url):
        asked.append(url)
        return answer(reading(datetime(2026, 12, 23, 6, tzinfo=timezone.utc), 36.0, place=BALDY))

    stations = {"snotel": [], "nws": [{"id": "AMB", "name": "Alta - Mt Baldy", "elevation": 3373}]}
    import conditions
    from test_conditions import Source, snotel
    from test_wind import NOW

    conditions.run(
        tmp_path, index.empty(), [], NOW, stations=stations, download=Source([]), fetch=snotel,
        read_hour=Model([at(back) for back in range(48)]), read_grid=nothing_published, ask_stations=service, say=quiet,
    )
    assert len(asked) == 2 and "start=2026-12-22T06:30:00Z&end=2026-12-23T06:30:00Z" in asked[1]
    check = read_summary(tmp_path, "wind-day/2026/12/23/0600")[1]["stationCheck"]
    # At 06:00 the made-up model blows 6 m/s, and the station read 10.
    assert check["compared"] == 1 and check["stations"][0]["model"] == 6.0 and check["stations"][0]["station"] == 10.0
    # No reading falls in the day of the 22nd, so that summary goes out without the check.
    assert "stationCheck" not in read_summary(tmp_path, "wind-day/2026/12/22/0600")[1]


def test_naming_days_of_snow_makes_no_summary(tmp_path):
    import conditions
    from test_conditions import STATIONS, Source, snotel
    from test_wind import NOW

    bucket = Published(whole_day(day=datetime(2026, 12, 23, 6, tzinfo=timezone.utc)))
    made = conditions.run(
        tmp_path, bucket.index, [], NOW, stations=STATIONS, download=Source([]), fetch=snotel, read_grid=bucket, say=quiet
    )
    assert made == 0 and not bucket.asked
