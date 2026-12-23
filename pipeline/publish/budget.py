"""The free-tier budget for the storage host, with no network in it.

Cloudflare R2 has no spending cap. What it has is a free allowance each
month, and a bill for anything past it. This file holds that allowance,
the lower caps Facet holds itself to, and the arithmetic that decides
whether an upload may start. How the caps were chosen is in
docs/architecture/pipelines/free-tier-budget.md.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta

# The free allowance, read from https://developers.cloudflare.com/r2/pricing/
# on 2026-12-17. It covers the whole account, not one bucket. Usage is
# rounded up to the next unit, so one byte over 10 GB is billed as 1 GB.
FREE_STORAGE_BYTES = 10 * 10**9
FREE_CLASS_A = 1_000_000  # writes and listings in a month
FREE_CLASS_B = 10_000_000  # reads in a month

# Facet's own caps. An upload that would pass any of them does not start.
CAP_STORAGE_BYTES = 8 * 10**9  # everything in the bucket, after the upload
CAP_OBJECTS = 200_000  # everything in the bucket, after the upload
CAP_CLASS_A_WINDOW = 500_000  # writes and listings in any 31 days
CAP_CLASS_A_PUBLISH = 100_000  # writes and listings in one upload
MAX_FILE_BYTES = 100 * 10**6  # one file, sent as one request

# The monitor's thresholds, as shares of the free allowance.
WARN_SHARE = 0.5
SHUT_OFF_SHARE = 0.8

WINDOW_DAYS = 31
LIST_PAGE = 1000  # keys in one listing request
PUT_ATTEMPTS = 2  # an upload is tried at most twice, and both tries are billed
LEDGER_KEEP_DAYS = 62


class OverBudget(Exception):
    """An upload was refused. Nothing was uploaded."""

    def __init__(self, problems: list[str]):
        super().__init__("Refused, nothing was uploaded:\n" + "\n".join(f"- {p}" for p in problems))
        self.problems = problems


@dataclass(frozen=True)
class Upload:
    key: str
    path: str
    size: int


@dataclass
class Plan:
    """What one upload would do to the bucket."""

    uploads: list[Upload] = field(default_factory=list)
    unchanged: int = 0
    list_pages: int = 0
    objects_before: int = 0
    bytes_before: int = 0
    objects_after: int = 0
    bytes_after: int = 0

    @property
    def class_a(self) -> int:
        """Billed writes and listings, counted as if every upload were tried twice.

        The two extra are the ledger's own writes, before and after.
        """
        return self.list_pages + PUT_ATTEMPTS * len(self.uploads) + 2


def make_plan(
    local: dict[str, tuple[str, int, str]],
    remote: dict[str, tuple[int, str]],
    list_pages: int,
) -> Plan:
    """Compares the files to publish with what the bucket holds.

    `local` maps each key to (path, size, md5). `remote` maps every key in
    the bucket to (size, etag). A file whose size and md5 match the bucket's
    copy is left alone. Nothing is ever deleted.
    """
    plan = Plan(
        list_pages=list_pages,
        objects_before=len(remote),
        bytes_before=sum(size for size, _ in remote.values()),
    )
    plan.objects_after = plan.objects_before
    plan.bytes_after = plan.bytes_before
    for key in sorted(local):
        path, size, md5 = local[key]
        there = remote.get(key)
        if there is not None and there[0] == size and there[1].strip('"') == md5:
            plan.unchanged += 1
            continue
        plan.uploads.append(Upload(key, path, size))
        if there is None:
            plan.objects_after += 1
            plan.bytes_after += size
        else:
            plan.bytes_after += size - there[0]
    return plan


def problems_with(plan: Plan, spent_in_window: int) -> list[str]:
    """Every cap the plan would pass, in words. Empty means it may run."""
    problems = []
    if plan.bytes_after > CAP_STORAGE_BYTES:
        problems.append(
            f"The bucket would hold {plan.bytes_after / 1e9:.2f} GB. The cap is "
            f"{CAP_STORAGE_BYTES / 1e9:.0f} GB and the free allowance is "
            f"{FREE_STORAGE_BYTES / 1e9:.0f} GB. Delete an old version first."
        )
    if plan.objects_after > CAP_OBJECTS:
        problems.append(f"The bucket would hold {plan.objects_after:,} files. The cap is {CAP_OBJECTS:,}.")
    if plan.class_a > CAP_CLASS_A_PUBLISH:
        problems.append(
            f"This upload could cost {plan.class_a:,} write operations. The cap for one upload is {CAP_CLASS_A_PUBLISH:,}."
        )
    if spent_in_window + plan.class_a > CAP_CLASS_A_WINDOW:
        problems.append(
            f"Uploads have cost {spent_in_window:,} write operations in the last {WINDOW_DAYS} days and "
            f"this one could cost {plan.class_a:,}. The cap is {CAP_CLASS_A_WINDOW:,} and the free "
            f"allowance is {FREE_CLASS_A:,} a month."
        )
    too_big = [u for u in plan.uploads if u.size > MAX_FILE_BYTES]
    if too_big:
        problems.append(
            f"{len(too_big)} files are over {MAX_FILE_BYTES / 1e6:.0f} MB, the largest sent in one request "
            f"(first: {too_big[0].key})."
        )
    return problems


def ceiling_use(folder: str, remote: dict[str, tuple[int, str]], plan: Plan) -> tuple[int, int]:
    """What a folder would hold once the plan is done: (bytes, files).

    Counted from the same listing the plan was made from, so it costs no
    request of its own. A file the plan replaces counts once.
    """
    inside = folder.strip("/") + "/"
    sizes = {key: size for key, (size, _) in remote.items() if key.startswith(inside)}
    sizes.update({upload.key: upload.size for upload in plan.uploads if upload.key.startswith(inside)})
    return sum(sizes.values()), len(sizes)


def ceiling_problems(
    folder: str, most_bytes: int, most_files: int, remote: dict[str, tuple[int, str]], plan: Plan
) -> list[str]:
    """What a folder's own ceiling says about the plan. Empty means it may run.

    A folder that grows by a little every day, such as conditions/, is held
    to a ceiling far under the bucket's caps, so that it is stopped long
    before it could crowd out the terrain.
    """
    inside = folder.strip("/") + "/"
    held_bytes, held_files = ceiling_use(folder, remote, plan)
    problems = []
    if held_bytes > most_bytes:
        problems.append(f"{inside} would hold {held_bytes / 1e6:.1f} MB. Its ceiling is {most_bytes / 1e6:.0f} MB.")
    if held_files > most_files:
        problems.append(f"{inside} would hold {held_files:,} files. Its ceiling is {most_files:,}.")
    return problems


def ceiling_warning(
    folder: str, most_bytes: int, most_files: int, remote: dict[str, tuple[int, str]], plan: Plan
) -> str | None:
    """Says so when a folder is past half of its ceiling, while there is still time to clean it up.

    Nothing deletes by itself (ADR 029): hours of wind that have left the
    index stay in the bucket until a person removes them. This is how that
    person hears of it, months before the ceiling refuses an upload.
    """
    inside = folder.strip("/") + "/"
    held_bytes, held_files = ceiling_use(folder, remote, plan)
    if held_bytes * 2 <= most_bytes and held_files * 2 <= most_files:
        return None
    return (
        f"{inside} holds {held_files:,} files and {held_bytes / 1e6:.1f} MB, past half of its ceiling of "
        f"{most_files:,} files and {most_bytes / 1e6:.0f} MB. Uploads stop at the ceiling. "
        "Clean up the folders the index no longer names."
    )


def spent(entries: list[dict], now: datetime) -> int:
    """Write operations the ledger records in the last 31 days."""
    since = now - timedelta(days=WINDOW_DAYS)
    return sum(e["classA"] for e in entries if datetime.fromisoformat(e["at"]) > since)


def pruned(entries: list[dict], now: datetime) -> list[dict]:
    """The ledger without entries too old to matter."""
    since = now - timedelta(days=LEDGER_KEEP_DAYS)
    return [e for e in entries if datetime.fromisoformat(e["at"]) > since]


# Which operations are billed as what, from the pricing page. An operation
# the page does not name is counted as a write, the dearer kind.
CLASS_B_ACTIONS = {
    "HeadBucket",
    "HeadObject",
    "GetObject",
    "UsageSummary",
    "GetBucketEncryption",
    "GetBucketLocation",
    "GetBucketCors",
    "GetBucketLifecycleConfiguration",
}
FREE_ACTIONS = {"DeleteObject", "DeleteBucket", "AbortMultipartUpload"}


@dataclass
class Usage:
    """What the account used in the last 31 days, from Cloudflare's own counts."""

    class_a: int = 0
    class_b: int = 0
    storage_bytes: int = 0

    def shares(self) -> dict[str, float]:
        return {
            "storage": self.storage_bytes / FREE_STORAGE_BYTES,
            "write operations": self.class_a / FREE_CLASS_A,
            "read operations": self.class_b / FREE_CLASS_B,
        }


def usage_from(operations: list[dict], storage: list[dict]) -> Usage:
    """Adds up the rows of Cloudflare's two R2 analytics datasets.

    Storage is each bucket's largest size in the window, added together,
    which is never less than what is billed.
    """
    usage = Usage()
    for row in operations:
        action = row["dimensions"]["actionType"]
        requests = row["sum"]["requests"]
        if action in FREE_ACTIONS:
            continue
        if action in CLASS_B_ACTIONS:
            usage.class_b += requests
        else:
            usage.class_a += requests
    for row in storage:
        usage.storage_bytes += row["max"]["payloadSize"] + row["max"]["metadataSize"]
    return usage


def verdict(usage: Usage) -> tuple[str, list[str]]:
    """"ok", "warn" or "shut-off", and a line for each allowance."""
    level = "ok"
    lines = []
    for name, share in usage.shares().items():
        lines.append(f"{name}: {share:.1%} of the free allowance")
        if share >= SHUT_OFF_SHARE:
            level = "shut-off"
        elif share >= WARN_SHARE and level == "ok":
            level = "warn"
    return level, lines
