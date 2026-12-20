"""Tests for the daily check against the SNOTEL sites. No network."""

import json
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlparse

import site_check as sites

WHEN = datetime(2026, 12, 20, 6, tzinfo=timezone.utc)
SITES = [
    {"triplet": "1308:UT:SNTL", "name": "Atwater", "elevation": 2667, "latitude": 40.59, "longitude": -111.64},
    {"triplet": "366:UT:SNTL", "name": "Brighton", "elevation": 2679, "latitude": 40.6, "longitude": -111.58},
    {"triplet": "766:UT:SNTL", "name": "Snowbird", "elevation": 2795, "latitude": 40.57, "longitude": -111.66},
]


def answer(*stations):
    return json.dumps(
        [
            {
                "stationTriplet": triplet,
                "data": [{"stationElement": {"elementCode": "SNWD"}, "values": values}],
            }
            for triplet, values in stations
        ]
    )


def test_the_service_is_asked_in_its_own_clock_for_every_site_at_once():
    query = parse_qs(urlparse(sites.url_for(SITES, WHEN)).query)
    assert query["stationTriplets"] == ["1308:UT:SNTL,366:UT:SNTL,766:UT:SNTL"]
    # 06:00 UTC is 10 PM the evening before, Pacific Standard Time.
    assert query["beginDate"] == ["2026-12-19 19:00"] and query["endDate"] == ["2026-12-20 01:00"]
    assert query["elements"] == ["SNWD"] and query["duration"] == ["HOURLY"]


def test_the_reading_nearest_the_hour_is_taken_in_millimeters():
    body = answer(
        ("1308:UT:SNTL", [{"date": "2026-12-19 20:00", "value": 30}, {"date": "2026-12-19 22:00", "value": 35}]),
        ("366:UT:SNTL", [{"date": "2026-12-19 23:00", "value": 24}, {"date": "2026-12-19 22:00"}]),
        ("766:UT:SNTL", [{"date": "2026-12-19 12:00", "value": 40}]),
    )
    read = sites.readings(body, WHEN)
    assert read == {
        "1308:UT:SNTL": (889, "2026-12-20T06:00:00Z"),
        "366:UT:SNTL": (610, "2026-12-20T07:00:00Z"),
    }


def test_a_silent_site_is_listed_without_a_reading_and_left_out_of_the_mean():
    read = {"1308:UT:SNTL": (900, "2026-12-20T06:00:00Z"), "366:UT:SNTL": (600, "2026-12-20T06:00:00Z")}
    cells = {-111.64: 700, -111.58: 650, -111.66: 800}
    check = sites.compare(SITES, read, lambda longitude, latitude: cells[longitude])
    assert check["sites"][0] == {
        "triplet": "1308:UT:SNTL",
        "name": "Atwater",
        "elevation": 2667,
        "grid": 700,
        "site": 900,
        "read": "2026-12-20T06:00:00Z",
    }
    assert "site" not in check["sites"][2] and check["sites"][2]["grid"] == 800
    assert check["compared"] == 2
    assert check["meanDifference"] == 125 and check["meanGridLessSite"] == -75


def test_no_site_reporting_gives_a_check_with_no_mean():
    check = sites.compare(SITES, {}, lambda longitude, latitude: None)
    assert "meanDifference" not in check and len(check["sites"]) == 3
