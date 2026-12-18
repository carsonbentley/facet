"""Pulls the station sources and adds what they answer to the weather archive.

ADR 024: every pull is saved as it was received, in a file that is never
rewritten. One run writes one file for each source:

    <out>/<source>/<year>/<month>/<day>/<hour><minute>.json.xz    (UTC)

A file holds the time of the pull and, for each request, the address asked,
the status that came back and the answer's body as text. A request that
failed is in the file with its error. A source that is down leaves a file
of failures and never fails the run (ADR 019).

Each pull asks for the last three hours, so an hourly run that starts late
or is skipped once leaves no gap. The weather service keeps seven days,
which is the longest gap a pull can mend.

    python pipeline/weather/archive.py --out archive
    python pipeline/weather/archive.py --out archive --hours 168   # mend a long gap

The folder it writes is uploaded by pipeline/publish/publish.py and no
other way.

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import lzma
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable

HERE = Path(__file__).parent
STATIONS = HERE / "stations.json"

# The weather service asks every program to say what it is.
USER_AGENT = "facet-weather-archive"
NWS = "https://api.weather.gov/stations/{id}/observations?start={start}"
SNOTEL = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data"
# Snow depth, snow water, air temperature, precipitation since October 1.
SNOTEL_ELEMENTS = "SNWD,WTEQ,TOBS,PREC"
PACIFIC_STANDARD = timedelta(hours=8)

# How far back a pull asks. The job runs every hour, so each reading is
# asked for three times and one skipped run loses nothing.
HOURS = 3
# The weather service keeps no more.
MOST_HOURS = 168

TRIES = 3
TIMEOUT_SECONDS = 30
# Between requests to one host, so a pull is never a burst.
PAUSE_SECONDS = 0.2

# What one request came to: the status and the body, or the error.
Answer = dict
Fetch = Callable[[str], Answer]


def fetch(url: str) -> Answer:
    """One GET. Never raises: what went wrong is the answer."""
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            return {"status": response.status, "body": response.read().decode("utf-8", "replace")}
    except urllib.error.HTTPError as error:
        return {"status": error.code, "error": str(error.reason)}
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        return {"status": None, "error": str(error)}


def ask(url: str, fetch: Fetch, sleep: Callable[[float], None]) -> dict:
    """Asks up to TRIES times. A busy or broken server is asked again; a plain no is not."""
    answer: Answer = {}
    for attempt in range(TRIES):
        if attempt:
            sleep(2.0 * attempt)
        answer = fetch(url)
        status = answer.get("status")
        if status is not None and status < 500 and status != 429:
            break
    return {"url": url, **answer}


def stamp(when: datetime) -> str:
    return when.strftime("%Y-%m-%dT%H:%M:%SZ")


def nws_urls(stations: dict, since: datetime, now: datetime) -> list[str]:
    start = urllib.parse.quote(stamp(since))
    return [NWS.format(id=station["id"], start=start) for station in stations["nws"]]


def snotel_urls(stations: dict, since: datetime, now: datetime) -> list[str]:
    query = urllib.parse.urlencode(
        {
            "stationTriplets": ",".join(site["triplet"] for site in stations["snotel"]),
            "elements": SNOTEL_ELEMENTS,
            "duration": "HOURLY",
            # The service's clock is Pacific Standard Time the year round.
            "beginDate": (since - PACIFIC_STANDARD).strftime("%Y-%m-%d %H:%M"),
            "endDate": (now - PACIFIC_STANDARD + timedelta(hours=1)).strftime("%Y-%m-%d %H:%M"),
        }
    )
    return [f"{SNOTEL}?{query}"]


SOURCES = {"nws": nws_urls, "snotel": snotel_urls}


def window(now: datetime, hours: float = HOURS) -> datetime:
    """The time a pull asks from."""
    return now - timedelta(hours=min(max(hours, 1), MOST_HOURS))


def path_of(out: Path, source: str, now: datetime) -> Path:
    return out / source / now.strftime("%Y/%m/%d/%H%M.json.xz")


def pull(
    out: Path,
    source: str,
    stations: dict,
    now: datetime,
    hours: float = HOURS,
    fetch: Fetch = fetch,
    sleep: Callable[[float], None] = time.sleep,
) -> Path | None:
    """One pull of one source, written to its file. None if that minute's file is already there."""
    target = path_of(out, source, now)
    if target.exists():
        return None
    since = window(now, hours)
    requests = []
    for url in SOURCES[source](stations, since, now):
        if requests:
            sleep(PAUSE_SECONDS)
        requests.append(ask(url, fetch, sleep))
    record = {"source": source, "pulled": stamp(now), "since": stamp(since), "requests": requests}
    target.parent.mkdir(parents=True, exist_ok=True)
    # xz, because the answers repeat themselves: half the size gzip makes.
    # Nothing in the file but the answers, so the same answers make the same bytes.
    target.write_bytes(lzma.compress(json.dumps(record, separators=(",", ":")).encode(), preset=9))
    return target


def summary(path: Path) -> str:
    record = json.loads(lzma.decompress(path.read_bytes()))
    failed = sum(1 for request in record["requests"] if request.get("status") != 200)
    size = path.stat().st_size
    return (
        f"{record['source']}: {len(record['requests'])} requests since {record['since']}, "
        f"{failed} failed, {size:,} bytes in {path}"
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, required=True, help="the archive's folder")
    parser.add_argument("--source", action="append", choices=sorted(SOURCES), help="default: all")
    parser.add_argument(
        "--hours", type=float, default=HOURS, help="how far back to ask; more mends a gap"
    )
    args = parser.parse_args()
    stations = json.loads(STATIONS.read_text())
    now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    for source in args.source or sorted(SOURCES):
        written = pull(args.out, source, stations, now, args.hours)
        print(summary(written) if written else f"{source}: this minute's file is already there")
    return 0


if __name__ == "__main__":
    sys.exit(main())
