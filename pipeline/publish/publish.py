"""Uploads a folder to the storage bucket, or refuses to.

The only way Facet writes to Cloudflare R2. Before the first file is sent
it lists the bucket, reads the ledger of what earlier uploads cost, and
checks the plan against the caps in budget.py. See
docs/architecture/pipelines/free-tier-budget.md.

    python pipeline/publish/publish.py data/terrain/wasatch-1 --prefix terrain/wasatch-1 \
        --content-encoding br --dry-run

It reads R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY from the
environment.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from budget import (  # noqa: E402
    CAP_CLASS_A_WINDOW,
    LIST_PAGE,
    PUT_ATTEMPTS,
    OverBudget,
    Plan,
    ceiling_problems,
    ceiling_warning,
    make_plan,
    problems_with,
    pruned,
    spent,
)

BUCKET = "facet-tiles"
LEDGER_KEY = "_budget/ledger.json"

# A published file never changes: a rebuild goes to a new version folder.
# So browsers and Cloudflare's cache may keep it for a year without asking
# again, and every request they answer is one the bucket is not billed for.
IMMUTABLE = "public, max-age=31536000, immutable"
# The few files that are replaced in place, such as a pointer to the
# current version, are checked again after five minutes.
MUTABLE = "public, max-age=300"


def _missing(error: Exception) -> bool:
    code = getattr(error, "response", {}).get("Error", {}).get("Code")
    return code in ("NoSuchKey", "404")


def read_ledger(client, bucket: str) -> list[dict]:
    """The ledger's entries. A bucket with no ledger yet has spent nothing."""
    try:
        body = client.get_object(Bucket=bucket, Key=LEDGER_KEY)["Body"].read()
    except Exception as error:
        if _missing(error):
            return []
        raise
    return json.loads(body)["entries"]


def write_ledger(client, bucket: str, entries: list[dict]) -> None:
    client.put_object(
        Bucket=bucket,
        Key=LEDGER_KEY,
        Body=json.dumps({"entries": entries}, indent=1).encode(),
        ContentType="application/json",
        CacheControl="no-store",
    )


def list_bucket(client, bucket: str) -> tuple[dict[str, tuple[int, str]], int]:
    """Every object in the bucket as key -> (size, etag), and the requests it took."""
    remote: dict[str, tuple[int, str]] = {}
    pages = 0
    token = None
    while True:
        extra = {"ContinuationToken": token} if token else {}
        page = client.list_objects_v2(Bucket=bucket, MaxKeys=LIST_PAGE, **extra)
        pages += 1
        for item in page.get("Contents", []):
            remote[item["Key"]] = (item["Size"], item["ETag"])
        if not page.get("IsTruncated"):
            return remote, pages
        token = page["NextContinuationToken"]


def local_files(folder: Path, prefix: str) -> dict[str, tuple[str, int, str]]:
    """Every file under `folder` as key -> (path, size, md5)."""
    files = {}
    for path in sorted(p for p in folder.rglob("*") if p.is_file()):
        digest = hashlib.md5(usedforsecurity=False)
        with open(path, "rb") as handle:
            while chunk := handle.read(1 << 20):
                digest.update(chunk)
        key = f"{prefix.strip('/')}/{path.relative_to(folder).as_posix()}"
        files[key] = (str(path), path.stat().st_size, digest.hexdigest())
    return files


def publish(
    client,
    folder: Path,
    prefix: str,
    *,
    bucket: str = BUCKET,
    content_encoding: str | None = None,
    mutable: tuple[str, ...] = (),
    ceiling: tuple[int, int] | None = None,
    dry_run: bool = False,
    now: datetime | None = None,
    say=print,
) -> Plan:
    """Uploads the files in `folder` that the bucket lacks, under `prefix`.

    Raises OverBudget, with nothing uploaded, if the result would pass a cap.
    `content_encoding` is set on every `.bin` file. Files named in `mutable`
    (paths under the folder) get the short cache time and are sent last, so
    a pointer only moves once what it points at is there. `ceiling` is the
    most bytes and the most files that the prefix's top folder may hold once
    the upload is done.
    """
    if not prefix.strip("/") or prefix.startswith("_budget"):
        raise ValueError("Give a folder in the bucket to publish into, such as terrain/wasatch-1.")
    now = now or datetime.now(timezone.utc)
    entries = pruned(read_ledger(client, bucket), now)
    already = spent(entries, now)
    if already >= CAP_CLASS_A_WINDOW:
        raise OverBudget(
            [f"Uploads have cost {already:,} write operations in the last 31 days. The cap is {CAP_CLASS_A_WINDOW:,}."]
        )

    remote, pages = list_bucket(client, bucket)
    plan = make_plan(local_files(folder, prefix), remote, pages)
    problems = problems_with(plan, already)
    if ceiling is not None:
        problems += ceiling_problems(prefix.strip("/").split("/")[0], *ceiling, remote, plan)
    say(
        f"{len(plan.uploads):,} files to upload, {plan.unchanged:,} already there. "
        f"The bucket goes from {plan.bytes_before / 1e9:.2f} GB to {plan.bytes_after / 1e9:.2f} GB."
    )

    # The cost goes in the ledger before the first file is sent, so an
    # upload that dies half-way has still been counted in full.
    refused = bool(problems) or dry_run
    cost = pages + 2 if refused else plan.class_a
    what = "refused" if problems else "dry run" if dry_run else "publish"
    entries.append({"at": now.isoformat(), "classA": cost, "what": f"{what} {prefix}"})
    write_ledger(client, bucket, entries)

    if problems:
        raise OverBudget(problems)
    if ceiling is not None:
        warning = ceiling_warning(prefix.strip("/").split("/")[0], *ceiling, remote, plan)
        if warning:
            warn(warning, say)
    if dry_run:
        say(f"Dry run: it would cost up to {plan.class_a:,} write operations. Nothing was uploaded.")
        return plan

    last = {f"{prefix.strip('/')}/{name}" for name in mutable}
    tried = 0
    for upload in sorted(plan.uploads, key=lambda u: u.key in last):
        headers = {
            "CacheControl": MUTABLE if upload.key in last else IMMUTABLE,
            "ContentType": mimetypes.guess_type(upload.key)[0] or "application/octet-stream",
        }
        if content_encoding and upload.key.endswith(".bin"):
            headers["ContentEncoding"] = content_encoding
        for attempt in range(PUT_ATTEMPTS):
            tried += 1
            try:
                with open(upload.path, "rb") as body:
                    client.put_object(Bucket=bucket, Key=upload.key, Body=body, **headers)
                break
            except Exception:
                if attempt == PUT_ATTEMPTS - 1:
                    say(f"Stopped at {upload.key} after {tried:,} requests. Run it again to send the rest.")
                    raise
    say(f"Uploaded {len(plan.uploads):,} files in {tried:,} requests.")
    return plan


def warn(text: str, say=print) -> None:
    """A warning a person will see: on the run's page in GitHub, and in its summary."""
    say(f"::warning::{text}")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as out:
            out.write(f"> [!WARNING]\n> {text}\n")


def r2_client(account_id: str, access_key: str, secret_key: str):
    """An S3 client for the account's R2 endpoint that never retries by itself."""
    import boto3
    from botocore.config import Config

    return boto3.client(
        "s3",
        endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        region_name="auto",
        config=Config(retries={"max_attempts": 1, "mode": "standard"}),
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("folder", type=Path)
    parser.add_argument("--prefix", required=True, help="folder in the bucket, such as terrain/wasatch-1")
    parser.add_argument("--bucket", default=BUCKET)
    parser.add_argument("--content-encoding", help="set on every .bin file, such as br")
    parser.add_argument("--mutable", action="append", default=[], help="a file that is replaced in place")
    parser.add_argument(
        "--ceiling",
        nargs=2,
        type=int,
        metavar=("MEGABYTES", "FILES"),
        help="the most the prefix's top folder may hold after the upload, such as 500 30000",
    )
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    if not args.folder.is_dir():
        parser.error(f"{args.folder} is not a folder")
    client = r2_client(
        os.environ["R2_ACCOUNT_ID"], os.environ["R2_ACCESS_KEY_ID"], os.environ["R2_SECRET_ACCESS_KEY"]
    )
    try:
        publish(
            client,
            args.folder,
            args.prefix,
            bucket=args.bucket,
            content_encoding=args.content_encoding,
            mutable=tuple(args.mutable),
            ceiling=(args.ceiling[0] * 10**6, args.ceiling[1]) if args.ceiling else None,
            dry_run=args.dry_run,
        )
    except OverBudget as refusal:
        print(refusal, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
