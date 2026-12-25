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
        self.fail_on = None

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

    def delete_object(self, Bucket, Key):
        if Key == self.fail_on:
            raise RuntimeError("connection reset")
        del self.objects[Key]
        self.deleted.append(Key)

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
    aged = "older than the index lists, out of the index for at least 2 days: may be deleted"
    assert f"conditions/wind/2026/11/23/1400  2 files, 102 bytes, {aged}" in text
    never = "never named by the index, newest file written under an hour ago: not yet a day"
    assert f"conditions/wind/2026/12/25/1700  2 files, 102 bytes, {never}" in text
    assert "Together 4 files" in text
    assert "--delete would remove 1 of the folders now, and 1 with --never-listed" in text


def quiet(*_):
    pass


def a_bucket_to_clean():
    """One folder of each kind that may go, one of each that may not yet, and one that waits to be asked for."""
    bucket, index = a_bucket()
    bucket.snapshot("wind/2026/11/23/1400")  # out since the 23rd
    bucket.snapshot("wind/2026/11/25/1600")  # out since 17:52 today
    bucket.snapshot("snow-depth/2026/12/23/0600-r2")
    index = index_file.with_snapshot(
        index,
        "snow-depth",
        "mm of snow",
        entry("2026-12-23T06:00:00Z", "snow-depth/2026/12/23/0600-r2", "2026-12-24T10:00:00Z"),
    )
    bucket.index(index)  # so snow-depth/2026/12/23/0600 was replaced 34 hours ago
    bucket.snapshot("wind/2026/12/20/0300-r2", written=NOW - timedelta(days=5))  # a remake that died
    bucket.snapshot("wind/2026/12/25/1700", written=NOW - timedelta(minutes=2))  # a run uploading now
    return bucket


def folders_left(bucket):
    return {key.rsplit("/", 1)[0] for key in bucket.objects if key.count("/") > 1 and key.startswith("conditions/")}


def test_delete_takes_only_what_has_been_out_of_the_index_for_a_day():
    bucket = a_bucket_to_clean()
    before = folders_left(bucket)
    said = []
    gone = cleanup.delete(bucket, "b", survey(bucket, "b"), NOW, say=said.append)
    assert gone == 2
    assert before - folders_left(bucket) == {
        "conditions/wind/2026/11/23/1400",
        "conditions/snow-depth/2026/12/23/0600",
    }
    assert sorted(bucket.deleted) == [
        "conditions/snow-depth/2026/12/23/0600/grid.bin",
        "conditions/snow-depth/2026/12/23/0600/snapshot.json",
        "conditions/wind/2026/11/23/1400/grid.bin",
        "conditions/wind/2026/11/23/1400/snapshot.json",
    ]
    assert said[-1] == "Deleted 2 folders, 4 files, 0.00 MB. 3 folders the index does not name were left."
    assert bucket.puts == 0


def test_delete_leaves_the_index_every_folder_it_names_and_the_rest_of_the_bucket():
    bucket = a_bucket_to_clean()
    cleanup.delete(bucket, "b", survey(bucket, "b"), NOW, never_listed=True, say=quiet)
    assert "conditions/index.json" in bucket.objects
    for key in ("terrain/wasatch-2/manifest.json", "_budget/ledger.json", "weather/2026/12/25/1700.json"):
        assert key in bucket.objects
    after = survey(bucket, "b")
    assert after.missing == ()
    assert after.listed == 5


def test_a_folder_the_index_never_named_goes_only_when_asked_for_and_only_after_a_day():
    bucket = a_bucket_to_clean()
    cleanup.delete(bucket, "b", survey(bucket, "b"), NOW, say=quiet)
    assert "conditions/wind/2026/12/20/0300-r2" in folders_left(bucket)
    cleanup.delete(bucket, "b", survey(bucket, "b"), NOW, never_listed=True, say=quiet)
    left = folders_left(bucket)
    assert "conditions/wind/2026/12/20/0300-r2" not in left
    # Two minutes old: it may be a run that has not sent its index yet.
    assert "conditions/wind/2026/12/25/1700" in left


def test_the_day_is_counted_to_the_minute():
    bucket = a_bucket_to_clean()
    replaced = at("2026-12-24T10:00:00Z")
    found = survey(bucket, "b")
    item = by_folder(found)["conditions/snow-depth/2026/12/23/0600"]
    assert not cleanup.may_go(item, replaced + timedelta(hours=23, minutes=59))
    assert cleanup.may_go(item, replaced + timedelta(hours=24))


def test_a_second_delete_finds_nothing_more_to_do():
    bucket = a_bucket_to_clean()
    cleanup.delete(bucket, "b", survey(bucket, "b"), NOW, say=quiet)
    bucket.deleted.clear()
    assert cleanup.delete(bucket, "b", survey(bucket, "b"), NOW, say=quiet) == 0
    assert bucket.deleted == []


def test_nothing_is_deleted_when_the_index_names_a_folder_the_listing_lacks():
    # A listing cut short would make the rest of the bucket look fine and hide what matters.
    bucket = a_bucket_to_clean()
    del bucket.objects["conditions/wind/2026/12/25/1500/grid.bin"]
    del bucket.objects["conditions/wind/2026/12/25/1500/snapshot.json"]
    with pytest.raises(Refused, match="Nothing was deleted"):
        cleanup.delete(bucket, "b", survey(bucket, "b"), NOW, say=quiet)
    assert bucket.deleted == []


@pytest.mark.parametrize(
    "key",
    [
        "terrain/wasatch-2/0/0/0.bin",
        "_budget/ledger.json",
        "conditions/index.json",
        "conditions/loose.bin",
        "conditions/../terrain/wasatch-2/manifest.json",
        "conditions//grid.bin",
        "conditionsX/wind/grid.bin",
        # Inside the folder by its spelling, and not by where it leads.
        "conditions/wind/2026/11/23/1400/../../../../../index.json",
    ],
)
def test_a_key_outside_a_folder_under_conditions_stops_the_whole_delete(key):
    bucket = a_bucket_to_clean()
    found = survey(bucket, "b")
    bucket.put(key)
    first = by_folder(found)["conditions/wind/2026/11/23/1400"]
    tampered = cleanup.Unlisted(first.folder, first.keys + (key,), first.size, first.why, first.since)
    hostile = cleanup.Survey(
        (tampered,) + tuple(item for item in found.unlisted if item is not first), found.listed, (), (), found.files, found.size, found.pages
    )
    with pytest.raises(Refused, match="Nothing was deleted"):
        cleanup.delete(bucket, "b", hostile, NOW + timedelta(days=30), never_listed=True, say=quiet)
    assert bucket.deleted == []
    assert key in bucket.objects


def test_a_key_from_another_folder_under_conditions_stops_the_whole_delete():
    bucket = a_bucket_to_clean()
    found = survey(bucket, "b")
    first = found.unlisted[0]
    named = "conditions/wind/2026/12/25/1600/grid.bin"
    tampered = cleanup.Unlisted(first.folder, first.keys + (named,), first.size, first.why, first.since)
    hostile = cleanup.Survey((tampered,), found.listed, (), (), found.files, found.size, found.pages)
    with pytest.raises(Refused, match="is not in"):
        cleanup.delete(bucket, "b", hostile, NOW + timedelta(days=30), say=quiet)
    assert bucket.deleted == []


def test_a_delete_that_fails_says_how_far_it_got_and_the_next_one_goes_on():
    bucket = a_bucket_to_clean()
    bucket.fail_on = "conditions/wind/2026/11/23/1400/grid.bin"
    said = []
    with pytest.raises(RuntimeError):
        cleanup.delete(bucket, "b", survey(bucket, "b"), NOW, say=said.append)
    assert "Stopped at conditions/wind/2026/11/23/1400/grid.bin after deleting 2 files" in said[-1]
    bucket.fail_on = None
    assert cleanup.delete(bucket, "b", survey(bucket, "b"), NOW, say=quiet) == 1
    assert "conditions/wind/2026/11/23/1400" not in folders_left(bucket)
