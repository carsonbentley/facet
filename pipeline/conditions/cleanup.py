"""Lists the folders under conditions/ that the index does not name, and deletes them only when asked to.

No job deletes anything (ADR 028). What piles up under `conditions/` is
removed by a person, with this script:

    python pipeline/conditions/cleanup.py             # list, and touch nothing

A folder is out of the index for one of three reasons, and the listing says
which:

- **replaced**: its moment was made again as a correction, and the index's
  entry points at the newer folder (ADR 014). It left the index when the
  correction was made.
- **aged**: it is an hour of wind older than the 30 days the index lists
  (ADR 029). It left with the first index written after it turned 30 days
  old.
- **never**: the index does not name it and neither reason above explains
  it. A run that died before it wrote the index leaves these. So does a
  run that is uploading right now, which is why they are treated with the
  most care.

The bucket keeps no old copies of the index, so when a folder left is
worked out from the index as it is now: every `made` time in it is a
moment at which an index was written.

It reads R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY from the
environment. It never writes a file. A listing costs one listing request
for every thousand files under `conditions/` and one read.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))

import snapshot_index as index_file  # noqa: E402
import wind  # noqa: E402

# The one folder of the bucket this script looks at.
ROOT = "conditions/"
INDEX_KEY = ROOT + "index.json"
LIST_PAGE = 1000  # keys in one listing request

# A snapshot's folder, counted from conditions/: layer, day, hour, and -r<n> on a correction.
FOLDER = re.compile(r"^([a-z0-9-]+)/(\d{4})/(\d{2})/(\d{2})/(\d{2})00(?:-r(\d+))?$")

# How long each hourly layer's snapshots stay in the index.
LISTED_FOR = {wind.LAYER: timedelta(days=wind.LISTED_DAYS)}

REPLACED, AGED, NEVER = "replaced", "aged", "never"


class Refused(Exception):
    """Something is not as the script expects, and it will not go on."""


@dataclass(frozen=True)
class Unlisted:
    """A folder the bucket holds and the index does not name."""

    folder: str  # its whole key in the bucket, with no slash at the end
    keys: tuple[str, ...]
    size: int
    why: str  # REPLACED, AGED or NEVER
    # REPLACED and AGED: it was out of the index by this moment.
    # NEVER: when its newest file was written.
    since: datetime


@dataclass(frozen=True)
class Survey:
    unlisted: tuple[Unlisted, ...]
    listed: int  # folders the index names and the bucket holds
    missing: tuple[str, ...]  # folders the index names and the bucket does not hold
    loose: tuple[str, ...]  # files straight under conditions/ other than the index
    files: int  # every file under conditions/
    size: int
    pages: int  # listing requests it took


def moment_of(text: str) -> datetime:
    return datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def list_conditions(client, bucket: str) -> tuple[dict[str, tuple[int, datetime]], int]:
    """Every object under conditions/ as key -> (size, when it was written), and the requests it took."""
    found: dict[str, tuple[int, datetime]] = {}
    pages = 0
    token = None
    while True:
        extra = {"ContinuationToken": token} if token else {}
        page = client.list_objects_v2(Bucket=bucket, Prefix=ROOT, MaxKeys=LIST_PAGE, **extra)
        pages += 1
        for item in page.get("Contents", []):
            if not item["Key"].startswith(ROOT):
                raise Refused(f"The listing of {ROOT} came back with {item['Key']}, which is outside it.")
            found[item["Key"]] = (item["Size"], item["LastModified"])
        if not page.get("IsTruncated"):
            return found, pages
        token = page["NextContinuationToken"]


def read_index(client, bucket: str) -> dict:
    """The index the bucket holds now. Without one, nothing can be told apart, so there is no going on."""
    try:
        text = client.get_object(Bucket=bucket, Key=INDEX_KEY)["Body"].read().decode()
    except Exception as error:
        code = getattr(error, "response", {}).get("Error", {}).get("Code")
        if code in ("NoSuchKey", "404"):
            raise Refused(f"The bucket has no {INDEX_KEY}, so no folder can be told from another.") from error
        raise
    try:
        index = index_file.read(text)
    except ValueError as error:
        raise Refused(f"{INDEX_KEY} will not read: {error}") from error
    if not any(listed.get("snapshots") for listed in index["layers"].values()):
        raise Refused(f"{INDEX_KEY} lists no snapshot at all, so every folder would look unlisted.")
    return index


def written_at(index: dict) -> list[datetime]:
    """Moments at which an index was certainly written, oldest first.

    A run stamps the snapshots it makes and the index it writes with the
    same time, and the index is the last file it sends.
    """
    times = {entry["made"] for listed in index["layers"].values() for entry in listed["snapshots"]}
    if index.get("made"):
        times.add(index["made"])
    return sorted(moment_of(text) for text in times)


def reason(index: dict, relative: str, newest_file: datetime) -> tuple[str, datetime]:
    """Why a folder the index does not name is out of it, and since when."""
    match = FOLDER.match(relative)
    if not match:
        return NEVER, newest_file
    layer, year, month, day, hour, revision = match.groups()
    try:
        moment = datetime(int(year), int(month), int(day), int(hour), tzinfo=timezone.utc)
    except ValueError:
        return NEVER, newest_file
    stamp = moment.strftime("%Y-%m-%dT%H:%M:%SZ")
    for entry in index["layers"].get(layer, {}).get("snapshots", []):
        if entry["for"] == stamp:
            # The index's entry for this moment points somewhere else. If
            # that is a later correction, this folder left when it was made.
            other = FOLDER.match(entry["folder"])
            if other and int(other.group(6) or 1) > int(revision or 1):
                return REPLACED, moment_of(entry["made"])
            return NEVER, newest_file
    kept = LISTED_FOR.get(layer)
    if kept is not None:
        # The first index written once the hour was older than the layer keeps.
        for written in written_at(index):
            if moment < written.replace(minute=0, second=0, microsecond=0) - kept:
                return AGED, written
    return NEVER, newest_file


def survey(client, bucket: str) -> Survey:
    """What is under conditions/, set against the index.

    The bucket is listed before the index is read, so a folder that a run
    adds in between is in the index and is not seen as unlisted.
    """
    found, pages = list_conditions(client, bucket)
    index = read_index(client, bucket)
    named = {
        ROOT + entry["folder"].strip("/") for listed in index["layers"].values() for entry in listed["snapshots"]
    }

    folders: dict[str, list[str]] = {}
    loose = []
    for key in sorted(found):
        folder = key.rsplit("/", 1)[0]
        if folder + "/" == ROOT:
            if key != INDEX_KEY:
                loose.append(key)
            continue
        folders.setdefault(folder, []).append(key)

    unlisted = []
    for folder, keys in folders.items():
        if folder in named:
            continue
        newest = max(found[key][1] for key in keys)
        why, since = reason(index, folder[len(ROOT) :], newest)
        unlisted.append(Unlisted(folder, tuple(keys), sum(found[key][0] for key in keys), why, since))
    return Survey(
        unlisted=tuple(unlisted),
        listed=len(named & set(folders)),
        missing=tuple(sorted(named - set(folders))),
        loose=tuple(loose),
        files=len(found),
        size=sum(size for size, _ in found.values()),
        pages=pages,
    )


def ago(then: datetime, now: datetime) -> str:
    hours = max((now - then).total_seconds(), 0) / 3600
    if hours < 1:
        return "under an hour"
    if hours < 48:
        return f"{int(hours)} hours"
    return f"{int(hours / 24)} days"


WHY = {
    REPLACED: "replaced by a correction",
    AGED: "older than the index lists",
    NEVER: "never named by the index",
}


def report(found: Survey, now: datetime, say=print) -> None:
    """The listing a person reads."""
    say(
        f"{ROOT} holds {found.files:,} files, {found.size / 1e6:.1f} MB. "
        f"The index names {found.listed + len(found.missing):,} folders."
    )
    if found.missing:
        say(f"The index names {len(found.missing):,} folders the bucket does not hold, the first {found.missing[0]}.")
    for key in found.loose:
        say(f"A file that belongs to no snapshot, left alone: {key}")
    if not found.unlisted:
        say("Every folder is named by the index. There is nothing to clean up.")
        return
    say(f"{len(found.unlisted):,} folders are not named by the index:")
    for item in found.unlisted:
        when = (
            f"newest file written {ago(item.since, now)} ago"
            if item.why == NEVER
            else f"out of the index for at least {ago(item.since, now)}"
        )
        say(f"  {item.folder}  {len(item.keys)} files, {item.size:,} bytes, {WHY[item.why]}, {when}")
    say(
        f"Together {sum(len(item.keys) for item in found.unlisted):,} files, "
        f"{sum(item.size for item in found.unlisted) / 1e6:.2f} MB."
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--bucket", default=None, help="the bucket; the upload guard's own by default")
    args = parser.parse_args()

    sys.path.insert(0, str(HERE.parent / "publish"))
    import publish

    client = publish.r2_client(
        os.environ["R2_ACCOUNT_ID"], os.environ["R2_ACCESS_KEY_ID"], os.environ["R2_SECRET_ACCESS_KEY"]
    )
    now = datetime.now(timezone.utc)
    try:
        found = survey(client, args.bucket or publish.BUCKET)
    except Refused as refusal:
        print(refusal, file=sys.stderr)
        return 1
    report(found, now)
    return 0


if __name__ == "__main__":
    sys.exit(main())
