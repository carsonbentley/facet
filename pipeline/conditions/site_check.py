"""The day's check of the snow grid against the SNOTEL sites (ADR 006).

Each day the job writes down, for every SNOTEL site in the box, the depth
the site read at the grid's hour and the depth of the one SNODAS cell the
site stands in. Nothing is blended and the grid is not bent to fit: SNODAS
has already taken these sites in. The page can then say how far apart the
two are that day.

Standard library only.
"""

from __future__ import annotations

import json
import urllib.parse
from datetime import datetime, timedelta

SNOTEL = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data"
# The service's clock is Pacific Standard Time the year round.
PACIFIC_STANDARD = timedelta(hours=8)
# A site's reading counts if it is within this long of the grid's hour.
NEAR = timedelta(hours=3)
MM_AN_INCH = 25.4


def url_for(sites: list[dict], when: datetime) -> str:
    """One request for every site's hourly snow depth around `when`."""
    local = when - PACIFIC_STANDARD
    query = urllib.parse.urlencode(
        {
            "stationTriplets": ",".join(site["triplet"] for site in sites),
            "elements": "SNWD",
            "duration": "HOURLY",
            "beginDate": (local - NEAR).strftime("%Y-%m-%d %H:%M"),
            "endDate": (local + NEAR).strftime("%Y-%m-%d %H:%M"),
        }
    )
    return f"{SNOTEL}?{query}"


def readings(body: str, when: datetime) -> dict[str, tuple[int, str]]:
    """Each site's depth in mm nearest `when`, and the time it was read, from the service's answer."""
    nearest: dict[str, tuple[int, str]] = {}
    for station in json.loads(body):
        best = None
        for element in station.get("data", []):
            if element.get("stationElement", {}).get("elementCode") != "SNWD":
                continue
            for reading in element.get("values", []):
                if reading.get("value") is None:
                    continue
                read = datetime.strptime(reading["date"], "%Y-%m-%d %H:%M").replace(tzinfo=when.tzinfo)
                read += PACIFIC_STANDARD
                away = abs(read - when)
                if away <= NEAR and (best is None or away < best[0]):
                    best = (away, round(reading["value"] * MM_AN_INCH), read.strftime("%Y-%m-%dT%H:%M:%SZ"))
        if best is not None:
            nearest[station["stationTriplet"]] = best[1:]
    return nearest


def compare(sites: list[dict], read: dict[str, tuple[int, str]], grid_at) -> dict:
    """The check as it is written into snapshot.json.

    `grid_at(longitude, latitude)` is the depth in mm of the cell a place
    stands in, or None. A site that did not report is listed without a
    reading, so the page can tell "silent" from "not a site".
    """
    rows = []
    differences = []
    for site in sites:
        row = {"triplet": site["triplet"], "name": site["name"], "elevation": site["elevation"]}
        row["grid"] = grid_at(site["longitude"], site["latitude"])
        if site["triplet"] in read:
            row["site"], row["read"] = read[site["triplet"]]
            if row["grid"] is not None:
                differences.append(row["grid"] - row["site"])
        rows.append(row)
    check = {"unit": "mm of snow", "source": "NRCS SNOTEL, hourly, provisional", "sites": rows}
    if differences:
        check["compared"] = len(differences)
        check["meanDifference"] = round(sum(abs(d) for d in differences) / len(differences))
        check["meanGridLessSite"] = round(sum(differences) / len(differences))
    return check
