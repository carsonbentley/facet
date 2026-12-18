"""Tests for the weather archive's pull, with no network: the fetch is a function."""

import json
import lzma
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import archive  # noqa: E402

NOW = datetime(2026, 12, 18, 0, 17, tzinfo=timezone.utc)
STATIONS = {
    "nws": [{"id": "AMB"}, {"id": "HDP"}, {"id": "CLN"}],
    "snotel": [{"triplet": "766:UT:SNTL"}, {"triplet": "366:UT:SNTL"}],
}


def read(path):
    return json.loads(lzma.decompress(path.read_bytes()))


def no_sleep(seconds):
    pass


def test_a_pull_is_one_file_named_by_its_time_holding_every_answer_as_received(tmp_path):
    asked = []

    def fetch(url):
        asked.append(url)
        return {"status": 200, "body": '{"features": [], "odd": "kept as it came \\u00e9"}'}

    path = archive.pull(tmp_path, "nws", STATIONS, NOW, fetch=fetch, sleep=no_sleep)
    assert path == tmp_path / "nws/2026/12/18/0017.json.xz"
    record = read(path)
    assert record["source"] == "nws"
    assert record["pulled"] == "2026-12-18T00:17:00Z"
    # Three hours back, so one skipped hourly run loses nothing.
    assert record["since"] == "2026-12-17T21:17:00Z"
    assert [request["url"] for request in record["requests"]] == asked
    assert asked == [
        f"https://api.weather.gov/stations/{name}/observations?start=2026-12-17T21%3A17%3A00Z"
        for name in ("AMB", "HDP", "CLN")
    ]
    # The body is the text that came, not a parsed copy of it.
    assert record["requests"][0]["body"] == '{"features": [], "odd": "kept as it came \\u00e9"}'


def test_snotel_is_one_request_for_every_site_on_the_services_own_clock():
    (url,) = archive.snotel_urls(STATIONS, archive.window(NOW), NOW)
    assert "stationTriplets=766%3AUT%3ASNTL%2C366%3AUT%3ASNTL" in url
    assert "duration=HOURLY" in url
    # 21:17 UTC is 13:17 Pacific Standard Time; the end is an hour past now.
    assert "beginDate=2026-12-17+13%3A17" in url
    assert "endDate=2026-12-17+17%3A17" in url


def test_a_source_that_is_down_leaves_a_file_of_failures_and_does_not_raise(tmp_path):
    def fetch(url):
        return {"status": None, "error": "timed out"}

    path = archive.pull(tmp_path, "nws", STATIONS, NOW, fetch=fetch, sleep=no_sleep)
    record = read(path)
    assert len(record["requests"]) == 3
    for request in record["requests"]:
        assert request["status"] is None
        assert request["error"] == "timed out"
        assert "body" not in request
    assert "3 failed" in archive.summary(path)


def test_a_busy_server_is_asked_again_and_a_plain_no_is_not(tmp_path):
    answers = {"AMB": [502, 502, 200], "HDP": [404], "CLN": [429, 200]}
    calls = []

    def fetch(url):
        name = url.split("/stations/")[1].split("/")[0]
        calls.append(name)
        status = answers[name].pop(0)
        return (
            {"status": status, "body": "{}"} if status == 200 else {"status": status, "error": "no"}
        )

    waits = []
    path = archive.pull(tmp_path, "nws", STATIONS, NOW, fetch=fetch, sleep=waits.append)
    assert calls == ["AMB", "AMB", "AMB", "HDP", "CLN", "CLN"]
    assert [request["status"] for request in read(path)["requests"]] == [200, 404, 200]
    # It waits before asking again, and between stations.
    assert len(waits) == 3 + 2


def test_a_server_that_stays_broken_is_given_up_after_three_tries(tmp_path):
    calls = []

    def fetch(url):
        calls.append(url)
        return {"status": 503, "error": "Service Unavailable"}

    path = archive.pull(tmp_path, "snotel", STATIONS, NOW, fetch=fetch, sleep=no_sleep)
    assert len(calls) == archive.TRIES
    assert read(path)["requests"][0]["status"] == 503


def test_a_file_is_never_rewritten(tmp_path):
    first = archive.pull(
        tmp_path,
        "nws",
        STATIONS,
        NOW,
        fetch=lambda url: {"status": 200, "body": "first"},
        sleep=no_sleep,
    )
    before = first.read_bytes()
    second = archive.pull(
        tmp_path,
        "nws",
        STATIONS,
        NOW,
        fetch=lambda url: {"status": 200, "body": "second"},
        sleep=no_sleep,
    )
    assert second is None
    assert first.read_bytes() == before


def test_the_same_answers_make_the_same_bytes(tmp_path):
    fetch = lambda url: {"status": 200, "body": "{}"}  # noqa: E731
    one = archive.pull(tmp_path / "a", "nws", STATIONS, NOW, fetch=fetch, sleep=no_sleep)
    two = archive.pull(tmp_path / "b", "nws", STATIONS, NOW, fetch=fetch, sleep=no_sleep)
    assert one.read_bytes() == two.read_bytes()


def test_a_pull_asks_no_further_back_than_the_weather_service_keeps():
    assert archive.window(NOW, 10_000) == datetime(2026, 12, 11, 0, 17, tzinfo=timezone.utc)
    assert archive.window(NOW, 168) == archive.window(NOW, 10_000)


def test_the_station_list_names_every_station_once():
    stations = json.loads(archive.STATIONS.read_text())
    names = [station["id"] for station in stations["nws"]]
    sites = [site["triplet"] for site in stations["snotel"]]
    assert len(names) == len(set(names)) >= 50
    assert len(sites) == len(set(sites)) >= 7
    # The seven sites ADR 019 names are all there.
    for number in (766, 1308, 366, 628, 814, 856, 1321):
        assert f"{number}:UT:SNTL" in sites
