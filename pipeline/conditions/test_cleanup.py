"""Tests for the cleanup script. Nothing here touches the network. The bucket is a dictionary."""

import io
import json
from datetime import datetime, timedelta, timezone

import pytest

import cleanup
import snapshot_index as index_file
from cleanup import AGED, NEVER, REPLACED, Refused, survey

NOW = datetime(2026, 12, 25, 20, 0, tzinfo=timezone.utc)


def at(text):
    return cleanup.moment_of(text)


class Missing(Exception):
    response = {"Error": {"Code": "NoSuchKey"}}


class FakeBucket:
    """The S3 calls the script makes. Every object has the time it was written."""

    def __init__(self):
        self.objects = {}
        self.written = {}
        self.deleted = []
        self.puts = 0
        self.lists = 0

    def put(self, key, body=b"x", written=NOW - timedelta(days=40)):
        self.objects[key] = body
        self.written[key] = written

    def snapshot(self, folder, written=NOW - timedelta(days=40)):
        self.put(f"conditions/{folder}/grid.bin", b"g" * 100, written)
        self.put(f"conditions/{folder}/snapshot.json", b"{}", written)

    def index(self, index, made="2026-12-25T17:52:36Z"):
        self.put("conditions/index.json", index_file.write(index, made).encode(), at(made))

    def get_object(self, Bucket, Key):
        if Key not in self.objects:
            raise Missing()
        return {"Body": io.BytesIO(self.objects[Key])}

    def put_object(self, **_):
        self.puts += 1
        raise AssertionError("the cleanup script never writes")

    def list_objects_v2(self, Bucket, Prefix, MaxKeys, ContinuationToken=None):
        self.lists += 1
        keys = sorted(key for key in self.objects if key.startswith(Prefix))
        start = int(ContinuationToken or 0)
        page = keys[start : start + MaxKeys]
        answer = {
            "Contents": [{"Key": k, "Size": len(self.objects[k]), "LastModified": self.written[k]} for k in page],
            "IsTruncated": start + MaxKeys < len(keys),
        }
        if answer["IsTruncated"]:
            answer["NextContinuationToken"] = str(start + MaxKeys)
        return answer


def entry(moment, folder, made):
    return {"for": moment, "made": made, "newestInput": moment, "folder": folder}


def a_bucket():
    """Two days of snow depth and the three newest hours of wind, all named by the index, and other things beside."""
    bucket = FakeBucket()
    index = index_file.empty()
    for day in ("23", "24"):
        folder = f"snow-depth/2026/12/{day}/0600"
        bucket.snapshot(folder)
        index = index_file.with_snapshot(
            index, "snow-depth", "mm of snow", entry(f"2026-12-{day}T06:00:00Z", folder, f"2026-12-{day}T15:30:00Z")
        )
    for hour in ("14", "15", "16"):
        folder = f"wind/2026/12/25/{hour}00"
        bucket.snapshot(folder)
        index = index_file.with_snapshot(
            index, "wind", "m/s", entry(f"2026-12-25T{hour}:00:00Z", folder, "2026-12-25T17:52:36Z")
        )
    bucket.index(index)
    # What the cleanup must never be shown, or must never touch.
    bucket.put("terrain/wasatch-2/manifest.json")
    bucket.put("_budget/ledger.json")
    bucket.put("weather/2026/12/25/1700.json")
    return bucket, index


def by_folder(found):
    return {item.folder: item for item in found.unlisted}


def test_a_bucket_where_the_index_names_every_folder_has_nothing_to_clean():
    bucket, _ = a_bucket()
    found = survey(bucket, "b")
    assert found.unlisted == ()
    assert found.listed == 5
    assert found.missing == ()
    assert found.files == 11
    said = []
    cleanup.report(found, NOW, said.append)
    assert "nothing to clean up" in said[-1]


def test_it_never_writes_and_looks_only_under_conditions():
    bucket, _ = a_bucket()
    found = survey(bucket, "b")
    assert bucket.puts == 0
    assert bucket.lists == 1
    assert found.size == 5 * 102 + len(bucket.objects["conditions/index.json"])


def test_a_folder_a_correction_replaced_left_the_index_when_the_correction_was_made():
    bucket, index = a_bucket()
    bucket.snapshot("snow-depth/2026/12/24/0600-r2")
    index = index_file.with_snapshot(
        index,
        "snow-depth",
        "mm of snow",
        entry("2026-12-24T06:00:00Z", "snow-depth/2026/12/24/0600-r2", "2026-12-25T09:00:00Z"),
    )
    bucket.index(index)
    found = survey(bucket, "b")
    (item,) = found.unlisted
    assert item.folder == "conditions/snow-depth/2026/12/24/0600"
    assert item.why == REPLACED
    assert item.since == at("2026-12-25T09:00:00Z")
    assert item.size == 102
    assert item.keys == (
        "conditions/snow-depth/2026/12/24/0600/grid.bin",
        "conditions/snow-depth/2026/12/24/0600/snapshot.json",
    )


def test_a_correction_that_never_reached_the_index_was_never_named():
    # The index still points at the first folder: the remake died before it wrote the index.
    bucket, _ = a_bucket()
    bucket.snapshot("snow-depth/2026/12/24/0600-r2", written=NOW - timedelta(hours=3))
    (item,) = survey(bucket, "b").unlisted
    assert item.why == NEVER
    assert item.since == NOW - timedelta(hours=3)


def test_an_hour_of_wind_left_with_the_first_index_written_after_it_turned_thirty_days_old():
    bucket, index = a_bucket()
    # The index was written at 15:30 on the 23rd and the 24th and at 17:52 on the 25th.
    # 15:00 on November 23 is out of the one written on the 23rd, by half an hour.
    bucket.snapshot("wind/2026/11/23/1400")
    # 15:00 itself was still listed then (the hour that has just begun minus 30 days), and left on the 24th.
    bucket.snapshot("wind/2026/11/23/1500")
    bucket.snapshot("wind/2026/11/25/1600")
    found = by_folder(survey(bucket, "b"))
    assert found["conditions/wind/2026/11/23/1400"].why == AGED
    assert found["conditions/wind/2026/11/23/1400"].since == at("2026-12-23T15:30:00Z")
    assert found["conditions/wind/2026/11/23/1500"].since == at("2026-12-24T15:30:00Z")
    assert found["conditions/wind/2026/11/25/1600"].since == at("2026-12-25T17:52:36Z")


def test_an_hour_inside_the_thirty_days_that_the_index_lacks_was_never_named():
    # A run that died, or one that is uploading now: its hour is one the index would list.
    bucket, _ = a_bucket()
    bucket.snapshot("wind/2026/12/25/1700", written=NOW - timedelta(minutes=2))
    (item,) = survey(bucket, "b").unlisted
    assert item.why == NEVER
    assert item.since == NOW - timedelta(minutes=2)


def test_an_old_day_of_snow_the_index_lacks_did_not_age_out():
    # Snow is listed for good, so nothing about its age explains a missing entry.
    bucket, _ = a_bucket()
    bucket.snapshot("snow-depth/2026/10/01/0600")
    (item,) = survey(bucket, "b").unlisted
    assert item.why == NEVER


def test_a_folder_with_a_name_no_snapshot_has_was_never_named():
    bucket, _ = a_bucket()
    bucket.put("conditions/scratch/notes.txt", written=NOW - timedelta(days=3))
    bucket.put("conditions/wind/2026/13/45/9900/grid.bin")
    found = by_folder(survey(bucket, "b"))
    assert found["conditions/scratch"].why == NEVER
    assert found["conditions/wind/2026/13/45/9900"].why == NEVER


def test_a_file_straight_under_conditions_is_reported_and_belongs_to_no_folder():
    bucket, _ = a_bucket()
    bucket.put("conditions/index.json.bak")
    found = survey(bucket, "b")
    assert found.loose == ("conditions/index.json.bak",)
    assert found.unlisted == ()


def test_a_folder_the_index_names_and_the_bucket_lacks_is_reported():
    bucket, _ = a_bucket()
    del bucket.objects["conditions/wind/2026/12/25/1500/grid.bin"]
    del bucket.objects["conditions/wind/2026/12/25/1500/snapshot.json"]
    found = survey(bucket, "b")
    assert found.missing == ("conditions/wind/2026/12/25/1500",)
    assert found.listed == 4


def test_without_an_index_nothing_can_be_told_apart():
    bucket, _ = a_bucket()
    del bucket.objects["conditions/index.json"]
    with pytest.raises(Refused, match="no conditions/index.json"):
        survey(bucket, "b")


def test_an_index_that_lists_nothing_or_will_not_read_is_refused():
    bucket, _ = a_bucket()
    bucket.index(index_file.empty())
    with pytest.raises(Refused, match="lists no snapshot"):
        survey(bucket, "b")
    bucket.put("conditions/index.json", json.dumps({"format": "something-else"}).encode())
    with pytest.raises(Refused, match="will not read"):
        survey(bucket, "b")


def test_a_listing_that_answers_with_a_key_outside_conditions_is_refused():
    class Careless(FakeBucket):
        def list_objects_v2(self, Bucket, Prefix, MaxKeys, ContinuationToken=None):
            return super().list_objects_v2(Bucket, "", MaxKeys, ContinuationToken)

    bucket, _ = a_bucket()
    careless = Careless()
    careless.objects, careless.written = bucket.objects, bucket.written
    with pytest.raises(Refused, match="outside"):
        survey(careless, "b")


def test_a_long_listing_is_read_page_by_page(monkeypatch):
    monkeypatch.setattr(cleanup, "LIST_PAGE", 4)
    bucket, _ = a_bucket()
    found = survey(bucket, "b")
    assert found.pages == 3
    assert found.files == 11


def test_the_listing_says_why_each_folder_is_out_and_for_how_long():
    bucket, _ = a_bucket()
    bucket.snapshot("wind/2026/11/23/1400")
    bucket.snapshot("wind/2026/12/25/1700", written=NOW - timedelta(minutes=2))
    said = []
    cleanup.report(survey(bucket, "b"), NOW, said.append)
    text = "\n".join(said)
    assert "2 folders are not named by the index" in text
    aged = "older than the index lists, out of the index for at least 2 days"
    assert f"conditions/wind/2026/11/23/1400  2 files, 102 bytes, {aged}" in text
    never = "never named by the index, newest file written under an hour ago"
    assert f"conditions/wind/2026/12/25/1700  2 files, 102 bytes, {never}" in text
    assert "Together 4 files" in text
