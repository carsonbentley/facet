"""The conditions job: makes the snow and wind snapshots the index lacks (ADR 006, 014, 028, 029).

For each of the last few days it looks in the index. A day the index does
not list is fetched from SNODAS, cut to the box, put on the snapshot grid
and written as a folder for each layer:

    <out>/<layer>/<year>/<month>/<day>/0600/grid.bin        what the page draws
    <out>/<layer>/<year>/<month>/<day>/0600/snapshot.json   what it is and where it came from
    <out>/index.json                                        every snapshot there is

    python pipeline/conditions/conditions.py --out conditions --from-bucket
    python pipeline/conditions/conditions.py --out conditions --index old-index.json --day 2026-12-19
    python pipeline/conditions/conditions.py --out conditions --from-bucket --since 2026-10-01 --most 10

Then it does the same for each hour of the last two days: an hour of wind
the index does not list is read from the HRRR model's archive and written
as `<out>/wind/<year>/<month>/<day>/<hour>00/` (wind.py).

A day that SNODAS has not posted yet, an hour the model's archive does not
hold yet, or a file that will not read, is left out and tried again by the
next run. It never fails the run: a gap is a gap (ADR 014). A run with
nothing new writes nothing, and then there is nothing to upload.

The folder it writes is uploaded by pipeline/publish/publish.py and no
other way. The job itself only ever reads the bucket, for the index.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))

import hrrr  # noqa: E402
import snapshot_grid as box_grid  # noqa: E402
import snapshot_index as index_file  # noqa: E402
import site_check  # noqa: E402
import snodas  # noqa: E402
import wind  # noqa: E402

STATIONS = HERE.parent / "weather" / "stations.json"
INDEX_KEY = "conditions/index.json"
SNAPSHOT_FORMAT = "facet-conditions-snapshot/1"
USER_AGENT = "facet-conditions"
# How many days back a run looks for a day the index lacks. A week of
# missed runs mends itself; a longer gap is filled by naming the days.
DAYS = 7
# How many days one run makes when it fills in from a start day (--since).
# Ten days is ten downloads of 17 MB and an upload of 61 files, about six
# minutes in the workflow. The same command is given again until none is left.
MOST = 10
TRIES = 3
TIMEOUT_SECONDS = 120

# Fetches a URL into a file. True if it is there, False if the server says
# it does not exist. Anything else raises OSError.
Download = Callable[[str, Path], bool]
# Fetches a URL as text, or raises OSError.
Fetch = Callable[[str], str]


def stamp(when: datetime) -> str:
    return when.strftime("%Y-%m-%dT%H:%M:%SZ")


def download(url: str, target: Path) -> bool:
    for attempt in range(TRIES):
        if attempt:
            time.sleep(5.0 * attempt)
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response, open(target, "wb") as out:
                while chunk := response.read(1 << 20):
                    out.write(chunk)
            return True
        except urllib.error.HTTPError as error:
            if error.code in (403, 404):
                return False
            failure: OSError = error
        except OSError as error:
            failure = error
    raise failure


def fetch_text(url: str) -> str:
    """Asks up to three times. SNOTEL's service answers 500 now and then, and a snapshot is never made twice."""
    for attempt in range(TRIES):
        if attempt:
            time.sleep(5.0 * attempt)
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as error:
            if error.code < 500:
                # The question was wrong. Asking again gets the same answer.
                raise
            failure: OSError = error
        except OSError as error:
            failure = error
    raise failure


def lacking(index: dict, days: list[date]) -> list[date]:
    """The days of `days` for which the index does not list every snow layer, oldest first."""
    return [
        day
        for day in sorted(days)
        if not all(
            index_file.has(index, layer, stamp(datetime(day.year, day.month, day.day, snodas.HOUR, tzinfo=timezone.utc)))
            for layer in snodas.LAYERS
        )
    ]


def days_since(first: date, last: date) -> list[date]:
    """Every day from `first` to `last`, both counted."""
    return [first + timedelta(days=step) for step in range((last - first).days + 1)]


def make_layer(tar_path: Path, layer: str):
    """One layer of a day on the snapshot grid: (stored numbers, the source grid, its header)."""
    source, header = snodas.read_product(tar_path, snodas.LAYERS[layer]["code"])
    east, north = box_grid.samples()
    longitude, latitude = box_grid.to_lonlat(east, north)
    blended = snodas.blend(source, *snodas.position(header, longitude, latitude))
    return box_grid.to_stored(blended), source, header


def describe(layer: str, stored, moment: str, made: str, header: dict, day: date) -> dict:
    """What snapshot.json says about a grid."""
    valued = stored[stored != box_grid.NO_VALUE]
    rows, columns = stored.shape
    about = snodas.LAYERS[layer]
    return {
        "format": SNAPSHOT_FORMAT,
        "layer": layer,
        "for": moment,
        "made": made,
        "newestInput": stamp(snodas.time_of(header)),
        "grid": {
            "crs": box_grid.CRS,
            "west": box_grid.BOX_WEST,
            "north": box_grid.BOX_NORTH,
            "spacing": box_grid.SPACING,
            "columns": columns,
            "rows": rows,
        },
        "unit": about["unit"],
        "unitSize": about["unitSize"],
        "least": int(valued.min()) if valued.size else None,
        "greatest": int(valued.max()) if valued.size else None,
        "withoutValue": int(stored.size - valued.size),
        "source": {
            "name": "SNODAS",
            "file": f"SNODAS_{day:%Y%m%d}.tar",
            "url": snodas.url_of(day),
            "product": about["code"],
            "cite": snodas.CITATION,
        },
    }


def check_sites(source, header: dict, moment: datetime, stations: dict, fetch: Fetch, say) -> dict | None:
    """The day's comparison with the SNOTEL sites, or None when the service does not answer."""
    try:
        read = site_check.readings(fetch(site_check.url_for(stations["snotel"], moment)), moment)
    except (OSError, ValueError, KeyError, TypeError) as error:
        say(f"  SNOTEL did not answer ({error}); the snapshot goes out without the site check.")
        return None
    return site_check.compare(
        stations["snotel"], read, lambda longitude, latitude: snodas.cell_at(source, header, longitude, latitude)
    )


def make_day(
    out: Path, index: dict, day: date, tar_path: Path, made: str, stations: dict, fetch: Fetch, remake: bool, say
) -> dict:
    """Writes the folders of every layer the index lacks for `day`. Returns the index that lists them."""
    moment = datetime(day.year, day.month, day.day, snodas.HOUR, tzinfo=timezone.utc)
    for layer, about in snodas.LAYERS.items():
        if index_file.has(index, layer, stamp(moment)) and not remake:
            continue
        stored, source, header = make_layer(tar_path, layer)
        description = describe(layer, stored, stamp(moment), made, header, day)
        if layer == "snow-depth":
            checked = check_sites(source, header, moment, stations, fetch, say)
            if checked is not None:
                description["siteCheck"] = checked
        folder = index_file.folder_for(index, layer, stamp(moment))
        target = out / folder
        target.mkdir(parents=True, exist_ok=True)
        packed = box_grid.compress(box_grid.pack(stored))
        (target / "grid.bin").write_bytes(packed)
        (target / "snapshot.json").write_text(json.dumps(description, indent=1) + "\n")
        entry = {"for": stamp(moment), "made": made, "newestInput": description["newestInput"], "folder": folder}
        index = index_file.with_snapshot(index, layer, about["unit"], entry)
        say(f"  {folder}: {len(packed):,} bytes, greatest {description['greatest']}")
    return index


def run(
    out: Path,
    old_index: dict,
    days: list[date],
    now: datetime,
    *,
    stations: dict,
    download: Download = download,
    fetch: Fetch = fetch_text,
    remake: bool = False,
    most: int | None = None,
    read_hour: wind.ReadHour | None = None,
    say=print,
) -> int:
    """Makes what the index lacks: snow for `days`, and wind for the last two days if `read_hour` is given.

    With `most`, it stops after making that many days, oldest first. A day
    the source does not have is not counted, so a hole in SNODAS's archive
    cannot use up a run.

    Returns how many snapshots' worth of moments were made: days of snow plus hours of wind.
    """
    index = old_index
    made_days = 0
    with tempfile.TemporaryDirectory() as scratch:
        for day in sorted(days):
            if most is not None and made_days >= most:
                break
            if not remake and not lacking(index, [day]):
                continue
            tar_path = Path(scratch) / f"SNODAS_{day:%Y%m%d}.tar"
            try:
                if not download(snodas.url_of(day), tar_path):
                    say(f"{day}: SNODAS has not posted this day. Left as a gap for the next run.")
                    continue
                say(f"{day}:")
                index = make_day(out, index, day, tar_path, stamp(now), stations, fetch, remake, say)
                made_days += 1
            except (OSError, snodas.NotSnodas, KeyError, ValueError) as error:
                # Whatever the source did, the run goes on to the next day.
                say(f"{day}: could not be made ({error}). Left as a gap for the next run.")
            finally:
                tar_path.unlink(missing_ok=True)
    made_hours = 0
    if read_hour is not None:
        index, made_hours = wind.make_hours(out, index, now, read_hour, say)
    if made_days or made_hours:
        # Hours of wind older than 30 days leave the listing. Nothing else may.
        index_file.check(old_index, index, leaving={wind.LAYER: wind.oldest_listed(now)})
        out.mkdir(parents=True, exist_ok=True)
        (out / "index.json").write_text(index_file.write(index, stamp(now)))
    return made_days + made_hours


def index_from_bucket() -> str | None:
    """The index as the bucket holds it now, read with the upload's own keys. None if there is none yet."""
    sys.path.insert(0, str(HERE.parent / "publish"))
    import publish

    client = publish.r2_client(
        os.environ["R2_ACCOUNT_ID"], os.environ["R2_ACCESS_KEY_ID"], os.environ["R2_SECRET_ACCESS_KEY"]
    )
    try:
        return client.get_object(Bucket=publish.BUCKET, Key=INDEX_KEY)["Body"].read().decode()
    except Exception as error:
        if publish._missing(error):
            return None
        raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, required=True, help="the folder to write, uploaded as conditions/")
    where = parser.add_mutually_exclusive_group()
    where.add_argument("--from-bucket", action="store_true", help="read the index the bucket holds now")
    where.add_argument("--index", type=Path, help="read the index from this file; with neither, start empty")
    parser.add_argument("--days", type=int, default=DAYS, help="how many days back to look for a missing day")
    parser.add_argument("--day", action="append", type=date.fromisoformat, help="make this day; may be given again")
    parser.add_argument(
        "--since",
        type=date.fromisoformat,
        help="fill in: make the oldest days from this one on that the index lacks, and no wind",
    )
    parser.add_argument("--most", type=int, default=MOST, help="with --since: how many days one run makes")
    parser.add_argument("--no-wind", action="store_true", help="make no wind; days named with --day make none either")
    parser.add_argument(
        "--remake",
        action="store_true",
        help="with --day: make a day the index already lists, as a correction in a new folder",
    )
    args = parser.parse_args()
    if args.remake and not args.day:
        parser.error("--remake needs the days named with --day")
    if args.since and args.day:
        parser.error("--since fills in the days the index lacks; name days with --day or give a start, not both")
    if args.since and args.most < 1:
        parser.error("--most is at least 1")

    now = datetime.now(timezone.utc).replace(microsecond=0)
    if args.from_bucket:
        text = index_from_bucket()
    else:
        text = args.index.read_text() if args.index else None
    old_index = index_file.read(text)
    if args.since:
        days = days_since(args.since, now.date())
    else:
        days = args.day or [now.date() - timedelta(days=back) for back in range(max(args.days, 1))]
    stations = json.loads(STATIONS.read_text())

    # Naming days, or a day to fill in from, is for filling in or correcting snow.
    # The wind of the last two days is every other run's work.
    read_hour = None if args.day or args.since or args.no_wind else hrrr.read_hour
    made = run(
        args.out,
        old_index,
        days,
        now,
        stations=stations,
        remake=args.remake,
        most=args.most if args.since else None,
        read_hour=read_hour,
    )
    print(f"Made {made}, counting a day of snow as one and an hour of wind as one." if made else "Nothing new to make.")
    left = None
    if args.since:
        new_index = index_file.read((args.out / "index.json").read_text()) if made else old_index
        still = lacking(new_index, days)
        left = len(still)
        if still:
            print(
                f"{left} days since {args.since} are still not in the index, the oldest {still[0]}. "
                "Give the same command again to go on."
            )
        else:
            print(f"Every day since {args.since} is in the index.")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            output.write(f"made={made}\n")
            if left is not None:
                output.write(f"left={left}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
