"""Reads what the Cloudflare account used and acts on it.

Run by .github/workflows/r2-usage.yml, which asks for every hour and gets
every few hours from GitHub. It asks Cloudflare's
analytics for the last 31 days of R2 operations and storage across the
whole account, and compares them with the free allowance:

- under half of every allowance: exits 0.
- half or more of any: exits 1, so the workflow fails and GitHub sends mail.
- four fifths or more of any: also takes the tile Worker off its public
  address, which is the only way the public reads the bucket. The page
  then shows its stand-in hills.

With --report-only it turns nothing off and fails only at four fifths. The
Worker's deploy runs it that way first, so a deploy cannot put back a
Worker that the monitor took down.

It reads R2_ACCOUNT_ID and CLOUDFLARE_API_TOKEN from the environment. The
token needs Account Analytics: Read, Workers Scripts: Edit and Workers R2
Storage: Edit. See docs/architecture/pipelines/free-tier-budget.md.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from budget import WINDOW_DAYS, Usage, usage_from, verdict  # noqa: E402

API = "https://api.cloudflare.com/client/v4"

QUERY = """
query ($account: String!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      operations: r2OperationsAdaptiveGroups(
        limit: 10000
        filter: { datetime_geq: $start, datetime_leq: $end }
      ) {
        sum { requests }
        dimensions { actionType }
      }
      storage: r2StorageAdaptiveGroups(
        limit: 10000
        filter: { datetime_geq: $start, datetime_leq: $end }
      ) {
        max { payloadSize metadataSize }
        dimensions { bucketName }
      }
    }
  }
}
"""


def call(method: str, url: str, token: str, body: dict) -> dict:
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        method=method,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)


def read_usage(account: str, token: str, now: datetime, call=call) -> Usage:
    """The account's R2 use over the last 31 days. Raises if Cloudflare gives no answer."""
    variables = {
        "account": account,
        "start": (now - timedelta(days=WINDOW_DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "end": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    answer = call("POST", f"{API}/graphql", token, {"query": QUERY, "variables": variables})
    if answer.get("errors") or not answer.get("data"):
        raise RuntimeError(f"Cloudflare did not answer the usage query: {answer.get('errors')}")
    accounts = answer["data"]["viewer"]["accounts"]
    if len(accounts) != 1:
        raise RuntimeError("The token cannot read this account's analytics.")
    return usage_from(accounts[0]["operations"], accounts[0]["storage"])


def shut_off(account: str, token: str, bucket: str, worker: str, call=call) -> None:
    """Stops the public from reading the bucket.

    Takes the Worker off workers.dev, and turns off the bucket's own r2.dev
    address in case someone turned it on.
    """
    requests = (
        ("POST", f"{API}/accounts/{account}/workers/scripts/{worker}/subdomain", {"enabled": False, "previews_enabled": False}),
        ("PUT", f"{API}/accounts/{account}/r2/buckets/{bucket}/domains/managed", {"enabled": False}),
    )
    failures = []
    for method, url, body in requests:
        try:
            answer = call(method, url, token, body)
            if not answer.get("success"):
                failures.append(f"{url}: {answer.get('errors')}")
        except Exception as error:  # try the second even if the first fails
            failures.append(f"{url}: {error}")
    if failures:
        raise RuntimeError("Cloudflare did not turn off: " + "; ".join(failures))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--bucket", default="facet-tiles")
    parser.add_argument("--worker", default="facet-tiles", help="the tile Worker's name")
    parser.add_argument("--report-only", action="store_true", help="turn nothing off, fail only at four fifths")
    args = parser.parse_args()
    account, token = os.environ["R2_ACCOUNT_ID"], os.environ["CLOUDFLARE_API_TOKEN"]

    usage = read_usage(account, token, datetime.now(timezone.utc))
    level, lines = verdict(usage)
    print(f"R2 use across the account in the last {WINDOW_DAYS} days:")
    for line in lines:
        print(f"- {line}")
    if level == "ok":
        return 0
    if level == "warn":
        print("::error::Past half of a free allowance. Nothing was turned off.")
        return 0 if args.report_only else 1
    if args.report_only:
        print("::error::Past four fifths of a free allowance.")
        return 1
    shut_off(account, token, args.bucket, args.worker)
    print(f"::error::Past four fifths of a free allowance. The {args.worker} Worker is now OFF its public address.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
