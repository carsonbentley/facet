"""Tests for the free-tier guard. Run with: python -m pytest pipeline/publish

Nothing here touches the network. The bucket is a dictionary.
"""

import hashlib
import io
import json
from datetime import datetime, timedelta, timezone

import pytest

import budget
import usage as usage_module
from budget import OverBudget, Usage, make_plan, problems_with, usage_from, verdict
from publish import IMMUTABLE, LEDGER_KEY, MUTABLE, publish

NOW = datetime(2026, 12, 17, 12, 0, tzinfo=timezone.utc)


class Missing(Exception):
    response = {"Error": {"Code": "NoSuchKey"}}


class FakeBucket:
    """The four S3 calls publish() makes, counted the way R2 bills them."""

    def __init__(self):
        self.objects = {}
        self.headers = {}
        self.class_a = 0
        self.puts = []
        self.fail_on = None

    def get_object(self, Bucket, Key):
        if Key not in self.objects:
            raise Missing()
        return {"Body": io.BytesIO(self.objects[Key])}

    def put_object(self, Bucket, Key, Body, **headers):
        self.class_a += 1
        if Key == self.fail_on:
            raise RuntimeError("connection reset")
        self.objects[Key] = Body if isinstance(Body, bytes) else Body.read()
        self.headers[Key] = headers
        self.puts.append(Key)

    def list_objects_v2(self, Bucket, MaxKeys, ContinuationToken=None):
        self.class_a += 1
        keys = sorted(self.objects)
        start = int(ContinuationToken or 0)
        page = keys[start : start + MaxKeys]
        answer = {
            "Contents": [
                {"Key": k, "Size": len(self.objects[k]), "ETag": f'"{hashlib.md5(self.objects[k]).hexdigest()}"'}
                for k in page
            ],
            "IsTruncated": start + MaxKeys < len(keys),
        }
        if answer["IsTruncated"]:
            answer["NextContinuationToken"] = str(start + MaxKeys)
        return answer

    def ledger(self):
        return json.loads(self.objects[LEDGER_KEY])["entries"]


def folder_of(tmp_path, files):
    for name, body in files.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(body)
    return tmp_path


TILES = {"manifest.json": b"{}", "0/1/2.bin": b"abc", "0/1/3.bin": b"defg"}


def quiet(*_):
    pass


def test_first_upload_sends_everything_with_cache_headers(tmp_path):
    bucket = FakeBucket()
    plan = publish(
        bucket, folder_of(tmp_path, TILES), "terrain/v1", content_encoding="br", mutable=("manifest.json",), now=NOW, say=quiet
    )
    assert len(plan.uploads) == 3
    assert bucket.objects["terrain/v1/0/1/2.bin"] == b"abc"
    assert bucket.headers["terrain/v1/0/1/2.bin"] == {
        "CacheControl": IMMUTABLE,
        "ContentType": "application/octet-stream",
        "ContentEncoding": "br",
    }
    assert bucket.headers["terrain/v1/manifest.json"] == {"CacheControl": MUTABLE, "ContentType": "application/json"}
    # The pointer goes last.
    assert bucket.puts[-1] == "terrain/v1/manifest.json"


def test_second_upload_sends_only_what_changed(tmp_path):
    bucket = FakeBucket()
    folder = folder_of(tmp_path, TILES)
    publish(bucket, folder, "terrain/v1", now=NOW, say=quiet)
    (folder / "0/1/3.bin").write_bytes(b"new!")  # same size, other bytes
    bucket.puts.clear()
    plan = publish(bucket, folder, "terrain/v1", now=NOW, say=quiet)
    assert [u.key for u in plan.uploads] == ["terrain/v1/0/1/3.bin"]
    assert plan.unchanged == 2
    assert bucket.puts == [LEDGER_KEY, "terrain/v1/0/1/3.bin"]


def test_the_ledger_never_counts_less_than_was_billed(tmp_path):
    bucket = FakeBucket()
    folder = folder_of(tmp_path, TILES)
    publish(bucket, folder, "terrain/v1", now=NOW, say=quiet)
    publish(bucket, folder, "terrain/v1", dry_run=True, now=NOW, say=quiet)
    assert budget.spent(bucket.ledger(), NOW) >= bucket.class_a


def test_over_the_storage_cap_uploads_nothing(tmp_path, monkeypatch):
    monkeypatch.setattr(budget, "CAP_STORAGE_BYTES", 8)
    bucket = FakeBucket()
    bucket.objects["terrain/old/a.bin"] = b"12345"
    with pytest.raises(OverBudget) as refusal:
        publish(bucket, folder_of(tmp_path, TILES), "terrain/v1", now=NOW, say=quiet)
    assert "Delete an old version first" in str(refusal.value)
    assert bucket.puts == [LEDGER_KEY]
    assert bucket.ledger()[-1]["what"] == "refused terrain/v1"


def test_a_folder_over_its_own_ceiling_uploads_nothing(tmp_path):
    bucket = FakeBucket()
    bucket.objects["conditions/snow-depth/a/grid.bin"] = b"x" * 600
    bucket.objects["terrain/v1/0/0/0.bin"] = b"y" * 5000  # another folder does not count
    folder = folder_of(tmp_path, {"snow-depth/b/grid.bin": b"z" * 500, "index.json": b"{}"})
    with pytest.raises(OverBudget, match="conditions/ would hold 0.0 MB") as refusal:
        publish(bucket, folder, "conditions", ceiling=(1000, 100), now=NOW, say=quiet)
    assert len(refusal.value.problems) == 1
    with pytest.raises(OverBudget, match="conditions/ would hold 3 files"):
        publish(bucket, folder, "conditions", ceiling=(10**6, 2), now=NOW, say=quiet)
    assert bucket.puts == [LEDGER_KEY, LEDGER_KEY]
    assert bucket.ledger()[-1]["what"] == "refused conditions"


def test_under_its_ceiling_a_folder_is_published_and_a_replaced_file_counts_once(tmp_path):
    bucket = FakeBucket()
    bucket.objects["conditions/index.json"] = b"old index"
    folder = folder_of(tmp_path, {"snow-depth/b/grid.bin": b"z" * 500, "index.json": b"{}"})
    publish(bucket, folder, "conditions", mutable=("index.json",), ceiling=(502, 2), now=NOW, say=quiet)
    assert bucket.objects["conditions/index.json"] == b"{}"
    assert bucket.puts[-1] == "conditions/index.json"


def test_past_half_of_its_ceiling_a_folder_is_published_with_a_warning(tmp_path, monkeypatch):
    summary = tmp_path / "summary.md"
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(summary))
    said = []
    bucket = FakeBucket()
    for hour in range(4):
        bucket.objects[f"conditions/wind/{hour}/grid.bin"] = b"x" * 10
    bucket.objects["terrain/v1/0/0/0.bin"] = b"y" * 5000  # another folder does not count
    folder = folder_of(tmp_path / "out", {"wind/4/grid.bin": b"z" * 10})
    # Five files of a ceiling of ten: half, and not past it.
    publish(bucket, folder, "conditions", ceiling=(10**6, 10), now=NOW, say=said.append)
    assert not any("::warning::" in line for line in said) and not summary.exists()
    # Six of ten.
    folder = folder_of(tmp_path / "more", {"wind/5/grid.bin": b"z" * 10})
    publish(bucket, folder, "conditions", ceiling=(10**6, 10), now=NOW, say=said.append)
    warnings = [line for line in said if line.startswith("::warning::")]
    assert len(warnings) == 1 and "conditions/ holds 6 files" in warnings[0] and "ceiling of 10 files" in warnings[0]
    assert "conditions/ holds 6 files" in summary.read_text()
    assert "conditions/wind/5/grid.bin" in bucket.objects
    # Bytes count as files do.
    folder = folder_of(tmp_path / "big", {"wind/6/grid.bin": b"z" * 10})
    said.clear()
    publish(bucket, folder, "conditions", ceiling=(130, 100), now=NOW, say=said.append)
    assert any(line.startswith("::warning::") for line in said)


def test_over_the_monthly_write_cap_uploads_nothing(tmp_path):
    bucket = FakeBucket()
    earlier = [{"at": (NOW - timedelta(days=30)).isoformat(), "classA": budget.CAP_CLASS_A_WINDOW - 5, "what": "x"}]
    bucket.objects[LEDGER_KEY] = json.dumps({"entries": earlier}).encode()
    with pytest.raises(OverBudget):
        publish(bucket, folder_of(tmp_path, TILES), "terrain/v1", now=NOW, say=quiet)
    assert not any(key.startswith("terrain/") for key in bucket.objects)


def test_a_spent_budget_refuses_before_listing(tmp_path):
    bucket = FakeBucket()
    earlier = [{"at": NOW.isoformat(), "classA": budget.CAP_CLASS_A_WINDOW, "what": "x"}]
    bucket.objects[LEDGER_KEY] = json.dumps({"entries": earlier}).encode()
    with pytest.raises(OverBudget):
        publish(bucket, folder_of(tmp_path, TILES), "terrain/v1", now=NOW, say=quiet)
    assert bucket.class_a == 0


def test_spending_older_than_the_window_is_forgotten(tmp_path):
    bucket = FakeBucket()
    earlier = [{"at": (NOW - timedelta(days=32)).isoformat(), "classA": budget.CAP_CLASS_A_WINDOW, "what": "x"}]
    bucket.objects[LEDGER_KEY] = json.dumps({"entries": earlier}).encode()
    publish(bucket, folder_of(tmp_path, TILES), "terrain/v1", now=NOW, say=quiet)
    assert "terrain/v1/0/1/2.bin" in bucket.objects


def test_a_dry_run_uploads_nothing_but_the_ledger(tmp_path):
    bucket = FakeBucket()
    plan = publish(bucket, folder_of(tmp_path, TILES), "terrain/v1", dry_run=True, now=NOW, say=quiet)
    assert len(plan.uploads) == 3
    assert list(bucket.objects) == [LEDGER_KEY]


def test_a_failed_upload_is_tried_twice_then_stops(tmp_path):
    bucket = FakeBucket()
    bucket.fail_on = "terrain/v1/0/1/3.bin"
    with pytest.raises(RuntimeError):
        publish(bucket, folder_of(tmp_path, TILES), "terrain/v1", now=NOW, say=quiet)
    assert budget.spent(bucket.ledger(), NOW) >= bucket.class_a
    assert "terrain/v1/manifest.json" not in bucket.objects


def test_listing_follows_every_page(tmp_path, monkeypatch):
    import publish as publish_module

    monkeypatch.setattr(publish_module, "LIST_PAGE", 2)
    bucket = FakeBucket()
    for n in range(5):
        bucket.objects[f"terrain/old/{n}.bin"] = b"x"
    plan = publish(bucket, folder_of(tmp_path, TILES), "terrain/v1", now=NOW, say=quiet)
    assert plan.list_pages == 3
    assert plan.objects_before == 5 and plan.objects_after == 8


def test_the_ledger_folder_cannot_be_published_into(tmp_path):
    with pytest.raises(ValueError):
        publish(FakeBucket(), folder_of(tmp_path, TILES), "_budget", now=NOW, say=quiet)
    with pytest.raises(ValueError):
        publish(FakeBucket(), folder_of(tmp_path, TILES), "/", now=NOW, say=quiet)


def test_one_whole_box_fits_and_a_third_copy_does_not():
    # The whole-box build: 30,308 tiles and a manifest, 3.30 GB.
    def box(version):
        return {f"terrain/{version}/{n}.bin": ("", 3_300_000_000 // 30_309, "m") for n in range(30_309)}

    first = make_plan(box("a"), {}, 1)
    assert problems_with(first, 0) == []
    assert first.class_a < budget.CAP_CLASS_A_PUBLISH

    two = {key: (size, "m") for version in "ab" for key, (_, size, _) in box(version).items()}
    third = make_plan(box("c"), two, 61)
    assert len(problems_with(third, 0)) == 1 and "8 GB" in problems_with(third, 0)[0]


def test_a_file_too_big_for_one_request_is_refused():
    plan = make_plan({"terrain/v1/big.bin": ("", budget.MAX_FILE_BYTES + 1, "m")}, {}, 1)
    assert "one request" in problems_with(plan, 0)[0]


def test_the_caps_sit_under_the_free_allowance():
    assert budget.CAP_STORAGE_BYTES < budget.FREE_STORAGE_BYTES
    assert budget.CAP_CLASS_A_WINDOW < budget.FREE_CLASS_A
    assert budget.CAP_CLASS_A_PUBLISH <= budget.CAP_CLASS_A_WINDOW
    assert budget.WARN_SHARE < budget.SHUT_OFF_SHARE < 1


def rows(**actions):
    return [{"sum": {"requests": n}, "dimensions": {"actionType": a}} for a, n in actions.items()]


def test_operations_are_sorted_into_what_they_cost():
    usage = usage_from(
        rows(GetObject=100, HeadObject=5, PutObject=7, ListObjects=2, DeleteObject=50, SomethingNew=1),
        [
            {"max": {"payloadSize": 3_000, "metadataSize": 10}, "dimensions": {"bucketName": "facet-tiles"}},
            {"max": {"payloadSize": 500, "metadataSize": 0}, "dimensions": {"bucketName": "other"}},
        ],
    )
    assert (usage.class_b, usage.class_a, usage.storage_bytes) == (105, 10, 3_510)


def test_the_verdict_follows_the_worst_allowance():
    assert verdict(Usage(class_b=4_999_999))[0] == "ok"
    assert verdict(Usage(class_b=5_000_000))[0] == "warn"
    assert verdict(Usage(class_a=800_000, class_b=5_000_000))[0] == "shut-off"
    assert verdict(Usage(storage_bytes=8 * 10**9))[0] == "shut-off"


def test_reading_usage_asks_for_the_whole_account_and_31_days():
    asked = []

    def call(method, url, token, body):
        asked.append((method, url, token, body))
        return {"data": {"viewer": {"accounts": [{"operations": rows(GetObject=3), "storage": []}]}}, "errors": None}

    usage = usage_module.read_usage("acct", "secret", NOW, call=call)
    assert usage.class_b == 3
    method, url, token, body = asked[0]
    assert (method, url, token) == ("POST", "https://api.cloudflare.com/client/v4/graphql", "secret")
    assert body["variables"] == {"account": "acct", "start": "2026-11-16T12:00:00Z", "end": "2026-12-17T12:00:00Z"}
    assert "bucketName:" not in body["query"]


def test_no_answer_from_cloudflare_is_an_error_not_a_pass():
    with pytest.raises(RuntimeError):
        usage_module.read_usage("a", "t", NOW, call=lambda *_: {"data": None, "errors": [{"message": "denied"}]})
    with pytest.raises(RuntimeError):
        usage_module.read_usage("a", "t", NOW, call=lambda *_: {"data": {"viewer": {"accounts": []}}})


def test_shut_off_takes_the_worker_down_and_the_dev_address():
    asked = []

    def call(method, url, token, body):
        asked.append((method, url.removeprefix(usage_module.API), body))
        return {"success": True}

    usage_module.shut_off("acct", "t", "facet-tiles", "facet-tiles", call=call)
    assert asked == [
        ("POST", "/accounts/acct/workers/scripts/facet-tiles/subdomain", {"enabled": False, "previews_enabled": False}),
        ("PUT", "/accounts/acct/r2/buckets/facet-tiles/domains/managed", {"enabled": False}),
    ]


def test_a_failed_shut_off_is_an_error_and_still_tries_the_rest():
    asked = []

    def call(method, url, token, body):
        asked.append(url)
        if "workers" in url:
            raise OSError("timed out")
        return {"success": True}

    with pytest.raises(RuntimeError):
        usage_module.shut_off("acct", "t", "b", "w", call=call)
    assert len(asked) == 2
