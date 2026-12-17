"""Reads what the Cloudflare account used and acts on it.

Run every hour by .github/workflows/r2-usage.yml. It asks Cloudflare's
analytics for the last 31 days of R2 operations and storage across the
whole account, and compares them with the free allowance:

- under half of every allowance: exits 0.
- half or more of any: exits 1, so the workflow fails and GitHub sends mail.
- four fifths or more of any: also turns off public reading of the bucket,
  if --shut-off names its domain. The page then shows its stand-in hills.

It reads R2_ACCOUNT_ID and CLOUDFLARE_API_TOKEN from the environment. The
token needs Account Analytics: Read, and Workers R2 Storage: Edit for the
shut-off. See docs/architecture/pipelines/free-tier-budget.md.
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


def shut_off(account: str, token: str, bucket: str, domain: str, call=call) -> None:
    """Stops the public from reading the bucket, at its own domain and at r2.dev."""
    base = f"{API}/accounts/{account}/r2/buckets/{bucket}/domains"
    for url in (f"{base}/custom/{domain}", f"{base}/managed"):
        answer = call("PUT", url, token, {"enabled": False})
        if not answer.get("success"):
            raise RuntimeError(f"Cloudflare refused to turn off {url}: {answer.get('errors')}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--bucket", default="facet-tiles")
    parser.add_argument("--shut-off", metavar="DOMAIN", help="the bucket's public domain, turned off at four fifths")
    args = parser.parse_args()
    account, token = os.environ["R2_ACCOUNT_ID"], os.environ["CLOUDFLARE_API_TOKEN"]

    usage = read_usage(account, token, datetime.now(timezone.utc))
    level, lines = verdict(usage)
    print(f"R2 use across the account in the last {WINDOW_DAYS} days:")
    for line in lines:
        print(f"- {line}")
    if level == "ok":
        return 0
    if level == "shut-off":
        if args.shut_off:
            shut_off(account, token, args.bucket, args.shut_off)
            print(f"::error::Past four fifths of a free allowance. Public reading of {args.bucket} is now OFF.")
        else:
            print("::error::Past four fifths of a free allowance, and no domain was given to turn off.")
    else:
        print("::error::Past half of a free allowance. Nothing was turned off.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
