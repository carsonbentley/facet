# The free-tier budget: how Facet stays at zero dollars

Facet's data lives in a Cloudflare R2 bucket ([ADR 018](../../adr/018-storage-and-compute-host.md)). R2 gives a free allowance every month and bills for anything past it. **Cloudflare has no spending cap for R2.** Its spending limits cover Workers and Durable Objects only, and its budget alerts send mail and stop nothing. So the cap has to be built, and this page is how.

- **Code:** [`pipeline/publish/`](../../../pipeline/publish/README.md)
- **Monitor:** [`.github/workflows/r2-usage.yml`](../../../.github/workflows/r2-usage.yml), every hour
- **Checked on:** 2026-12-17, against Cloudflare's [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [spend management](https://developers.cloudflare.com/billing/manage/spend-management/) and [budget alerts](https://developers.cloudflare.com/billing/manage/budget-alerts/) pages

## What is free, and what going over costs

The allowance is for the whole Cloudflare account, not one bucket. Usage is rounded up to the next unit, so one byte over is billed as a whole gigabyte.

| | Free each month | Price past that | Who can spend it |
| --- | --- | --- | --- |
| Storage | 10 GB | $0.0185 per GB a month from 2027-01-01 | Only the upload job |
| Write operations (Class A: uploads and listings) | 1 million | $4.50 per million | Only the upload job |
| Read operations (Class B: downloads) | 10 million | $0.36 per million | Anyone on the internet |
| Downloads by size (egress) | Unlimited | Free | |

Deleting is free. A read that Cloudflare's cache answers never reaches the bucket and is not counted.

The first two rows are spent only by Facet's own job, so they can be capped for certain. The third is spent by strangers, so it can be made very hard to run up and can be shut off, but not capped for certain. That is the honest limit of what follows. The size of that risk is small: ten million reads past the allowance costs $3.60.

## Guard 1: the upload job refuses before it uploads

[`publish.py`](../../../pipeline/publish/publish.py) is the only way anything is written to the bucket. Before the first file is sent it lists the whole bucket, reads a ledger of what earlier uploads cost, and works out what this one would do. If the answer passes any cap, it stops with nothing uploaded and says which cap and why.

| Cap | Value | Free allowance |
| --- | --- | --- |
| Everything in the bucket after the upload | 8 GB | 10 GB |
| Files in the bucket after the upload | 200,000 | none |
| Write operations in any 31 days | 500,000 | 1 million a month |
| Write operations in one upload | 100,000 | |
| One file | 100 MB | |

The whole-box terrain is 3.3 GB in 30,309 files. One copy fits, and so does a second beside it while a new version replaces an old one. A third does not: the job refuses until an old version is deleted, which is free.

How it keeps the count honest:

- **Only changed files are sent.** A file whose size and MD5 match the bucket's copy is skipped, so running the job twice costs one listing, not 30,000 uploads.
- **The ledger is written first.** The cost goes into `_budget/ledger.json` in the bucket before the first file is sent, so an upload that dies half-way is still counted in full.
- **It counts high.** Every upload is counted as two operations, because a failed try is billed too and the job tries at most twice. The listing and the ledger's own writes are counted.
- **Every file is one request.** Multipart uploads cost several operations a file and leave unfinished parts that are billed as storage, so the job does not use them.
- **Nothing is deleted by the job.** Making room is a decision for a person.
- **31 days, not a calendar month.** The window slides, so it does not matter which day Cloudflare's month starts.

What it cannot see: an upload made some other way, by the dashboard or another tool. Guard 3 sees those.

## Guard 2: caches answer the reads

Every published file is immutable: a rebuild goes to a new version folder. So the job uploads each one with `Cache-Control: public, max-age=31536000, immutable`. A browser that has a tile never asks for it again, and Cloudflare's cache answers other visitors without touching the bucket. The few files that are replaced in place get five minutes.

The headers only help if Cloudflare is told to cache these files, which is a setting on the domain (the checklist below). On the bucket's `r2.dev` address nothing is cached at all, which is one reason that address is turned off.

## Guard 3: the monitor, and the shut-off

Every hour a GitHub Actions job asks Cloudflare what the account really used in the last 31 days, and compares it with the free allowance:

- **Under half of every allowance:** nothing happens.
- **Half or more of any:** the job fails, and GitHub mails the repository's owner. Nothing is turned off.
- **Four fifths or more of any:** the job also turns off public reading of the bucket, at its own domain and at `r2.dev`. The page then cannot load its manifest and draws its stand-in hills, as it does today when the terrain is missing. Turning it back on is a person's decision: R2, the bucket, Settings, Custom Domains.

This counts everything, whoever did it. The gap it leaves is time: the job runs hourly and Cloudflare's counts lag, so a determined flood could go from four fifths to past the allowance before it is shut off. The domain rules below are what make that flood hard.

The monitor does nothing until its token exists (the checklist below). Until then it runs, warns that it is not watching, and passes.

## What is not proven yet

The upload job was run with the real S3 library against a stand-in S3 server, and the arithmetic is tested in CI. Nothing here has run against Cloudflare itself, because the account's keys are only in GitHub. The first real run of each is the test:

- the first `publish.py --dry-run` against the bucket;
- the first run of the monitor once its token is added. Run it by hand from the Actions tab and read its three percentages. The usage query and the two shut-off requests are written from Cloudflare's API pages and have not been sent.

## Checklist for the Cloudflare dashboard

Only the account's owner can do these. In order of how much each one matters:

1. **Turn off the `r2.dev` address.** R2, `facet-tiles`, Settings, Public Development URL, Disable. It is not cached and no rule below applies to it.
2. **Cache everything on the tile domain.** The domain, Caching, Cache Rules, Create rule. When the hostname equals the tile domain: Eligible for cache. Leave Edge TTL on "Use cache-control header if present".
3. **Turn on Smart Tiered Cache.** The domain, Caching, Tiered Cache. Free. Cloudflare's data centers then ask each other before they ask the bucket.
4. **Block what the page never asks for.** The domain, Security, WAF, Custom rules. Block when the hostname equals the tile domain and any of: the query string is not empty (a random `?x=` on the end is how someone gets around a cache), the method is not GET, HEAD or OPTIONS, or the path does not start with `/terrain/`.
5. **Rate limit.** The domain, Security, WAF, Rate limiting rules. The free plan has one rule: per address, counted over 10 seconds, blocked for 10 seconds. Start at 300 requests, and raise it if a fast pan loses tiles.
6. **Create the monitor's token.** My Profile, API Tokens, Create Token, custom: Account, Account Analytics, Read; and Account, Workers R2 Storage, Edit. Add it to the repository as the secret `CLOUDFLARE_API_TOKEN`, and add the tile domain as the repository variable `R2_PUBLIC_DOMAIN`. Then run the "R2 usage" workflow by hand once.
7. **Add a budget alert at $1.** Manage Account, Billing, Billable Usage, Create budget alert. It stops nothing, and it only fires once money is owed, so it is the last line and not the first.
8. **Abort unfinished multipart uploads after a day.** R2, `facet-tiles`, Settings, Object lifecycle rules. The job never starts one, so this only cleans up after other tools.
9. **Keep the upload keys narrow.** The R2 API token behind `R2_ACCESS_KEY_ID` should be Object Read & Write on `facet-tiles` only.

If the account ever holds a second bucket or another project, its use counts against the same allowance. The monitor sees it. The upload caps do not.
