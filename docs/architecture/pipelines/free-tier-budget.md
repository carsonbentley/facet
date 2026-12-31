# The free-tier budget: how Facet stays at zero dollars

Facet's data lives in a Cloudflare R2 bucket ([ADR 018](../../adr/018-storage-and-compute-host.md)). R2 gives a free allowance every month and bills for anything past it. **Cloudflare has no spending cap for R2.** Its spending limits cover Workers and Durable Objects only, and its budget alerts send mail and stop nothing. So the cap has to be built, and this page is how.

- **Decision:** [ADR 027](../../adr/027-tiles-through-a-worker.md)
- **Code:** [`pipeline/publish/`](../../../pipeline/publish/README.md) and [`worker/`](../../../worker/README.md)
- **Monitor:** [`.github/workflows/r2-usage.yml`](../../../.github/workflows/r2-usage.yml), asked for every hour and run by GitHub every few hours
- **Checked on:** 2026-12-17, against Cloudflare's [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [spend management](https://developers.cloudflare.com/billing/manage/spend-management/) and [budget alerts](https://developers.cloudflare.com/billing/manage/budget-alerts/) pages

## What is free, and what going over costs

The allowance is for the whole Cloudflare account, not one bucket. Usage is rounded up to the next unit, so one byte over is billed as a whole gigabyte.

| | Free each month | Price past that | Who can spend it | What caps it |
| --- | --- | --- | --- | --- |
| Storage | 10 GB | $0.0185 per GB a month from 2027-01-01 | Only the upload job | The upload job, at 8 GB |
| Write operations (Class A: uploads and listings) | 1 million | $4.50 per million | Only the upload job | The upload job, at 500,000 |
| Read operations (Class B: downloads) | 10 million | $0.36 per million | Anyone, through the Worker | The free Workers plan, at about 3.1 million |
| Downloads by size (egress) | Unlimited | Free | | |

Deleting is free. A read that a cache answers never reaches the bucket and is not counted.

## Guard 1: the bucket is private, and a free Worker is the only door

The bucket has no public address. The page reads tiles from a small Cloudflare Worker, [`worker/src/index.js`](../../../worker/src/index.js), at `facet-tiles.<account>.workers.dev`. The Worker reads the bucket through a binding and passes the file on.

This is what caps reads. The free Workers plan answers **100,000 requests a day** across the account, resets at midnight UTC, and after that returns an error page (Cloudflare's error 1027) without running the Worker. It does not bill. Every read of the bucket is one request to the Worker, so the bucket cannot be read more than 100,000 times a day, which is at most 3.1 million in a 31 day month against a free allowance of 10 million. No flood from outside can pass that, because Cloudflare stops counting before R2 does.

The Worker also keeps most requests from reaching the bucket at all:

- **Cloudflare's cache answers first.** A tile that the data center has seen is served from its cache and the bucket is not asked. A missing tile is remembered for five minutes.
- **No query strings.** A random `?x=` on the end is how someone asks for one file a million times past a cache. The page never sends one, so the Worker refuses them.
- **Only `/terrain/`, `/resorts/`, `/conditions/` and `/horizons/`.** Any other path, the ledger and the weather archive included, is refused without asking the bucket. Conditions were opened on 2026-12-20, when the first snapshots were published. A visit reads the index and one grid for each layer it looks at, and one more grid for each day the slider stops on. The grids never change and are kept by the browser for a year. The index is the one file that is asked for again, and Cloudflare's cache answers for it for five minutes at a time.
- **Only GET and HEAD.** The Worker has no code that writes or deletes.
- **Only Facet's pages may read from a browser.** Cross-origin permission is given to `https://carsonbentley.github.io` and `http://localhost:5173`.

The price of this guard is that the cap is also a ceiling on honest traffic. A visitor's first look loads a few hundred tiles, so the site serves a few hundred new visitors a day before tiles stop until midnight UTC. Repeat visits cost almost nothing, because the browser keeps every tile for a year.

Two things would remove the cap, and neither should happen without rereading this page: moving the account to the paid Workers plan, which has no daily limit, and giving the bucket a public address of its own.

## Guard 2: the upload job refuses before it uploads

[`publish.py`](../../../pipeline/publish/publish.py) is the only way anything is written to the bucket. Before the first file is sent it lists the whole bucket, reads a ledger of what earlier uploads cost, and works out what this one would do. If the answer passes any cap, it stops with nothing uploaded and says which cap and why.

| Cap | Value | Free allowance |
| --- | --- | --- |
| Everything in the bucket after the upload | 8 GB | 10 GB |
| Files in the bucket after the upload | 200,000 | none |
| Write operations in any 31 days | 500,000 | 1 million a month |
| Write operations in one upload | 100,000 | |
| One file | 100 MB | |

The whole-box terrain is 3.3 GB in 30,309 files. One copy fits, and so does a second beside it while a new version replaces an old one. A third does not: the job refuses until an old version is deleted, which is free.

The [weather archive](../../adr/024-weather-archive.md) goes through the same job every hour, into `weather/`. It adds two small files a run, about a third of a gigabyte a year. Each run costs about forty write operations, nearly all of them the listing of the bucket, which is about 30,000 a month. Two versions of the terrain and three years of archive fit under the storage cap together. If a cap is reached the hourly upload is refused like any other, and the weather service keeps those readings for seven days.

Conditions go into `conditions/`, a snapshot a day for each snow layer ([ADR 028](../../adr/028-conditions-snapshot-format.md)). A day of all three is six files and at most 44 kB, so a year is 16 MB and about 2,200 files. The folder is held to a ceiling of its own, 500 MB and 30,000 files. The guard checks it from the same listing as its other caps when [the conditions job](../../../pipeline/conditions/README.md) asks it to (`--ceiling 500 30000`), and refuses the upload when either would be passed. A run that finds nothing new reads the index and stops, without listing the bucket.

The season before the job's first day was filled in on 2026-12-24: the 74 days from October 1 to December 13, ten days an upload ([issue 143](https://github.com/carsonbentley/facet/issues/143)). The guard's dry run put one upload of ten days at 61 files and up to 155 write operations: one for each file and about 94 for listing the bucket and keeping the ledger. Eight uploads sent 452 files, so the whole season cost about 1,200 write operations, a quarter of one percent of the 500,000 cap, and at most 3.3 MB of storage: a day is at most 44 kB, and an October day with no snow in the box packs to 62 bytes. Filling in a whole season again, or another winter, costs the same.

Wind goes into the same folder every hour since 2026-12-23 ([ADR 029](../../adr/029-wind-source-and-hours-kept.md)): two files and about 17 kB an hour, so 48 files and 0.4 MB a day. The job is asked for every hour. A run that publishes costs about forty write operations for the listing and the ledger and one for each file, so at most about 35,000 a month, beside the weather archive's 30,000 and under a cap of 500,000. The files are what fills the folder: 17,520 a year. Hours leave the index after 30 days and are deleted by a person, never by a job, with [the cleanup script](../../../pipeline/conditions/README.md#cleaning-up): a workflow started by hand that lists what the index no longer names and deletes only when the word is typed, only under `conditions/`, and only what has been out of the index for a day. Each day's wind also gets a summary that is kept for good, two files and about 37 kB a day, so 730 files and 13 MB a year; the run that makes it reads the day's 24 hours back from the bucket, 24 read operations against a cap in the millions. So that this is not forgotten, the guard puts a warning on the run once `conditions/` is past half of its ceiling, 15,000 files or 250 MB, about nine months before an upload would be refused.

[Horizon files](horizons.md) go into `horizons/`, opened on 2026-12-31: one file for each terrain tile from level 2 up, 1,967 files and 0.28 GB for a bake of the whole range, written once for each terrain version. An upload costs about 4,000 write operations. The folder's ceiling is 1,000 MB and 5,000 files, room for two bakes, so two copies of the terrain, two of the horizons and a full `conditions/` are 7.7 GB. The bake itself reads 1,464 terrain tiles through the Worker, a seventieth of a day's requests. A visit asks for horizon files only when the light is switched to the real sun.

How it keeps the count honest:

- **Only changed files are sent.** A file whose size and MD5 match the bucket's copy is skipped, so running the job twice costs one listing, not 30,000 uploads.
- **The ledger is written first.** The cost goes into `_budget/ledger.json` in the bucket before the first file is sent, so an upload that dies half-way is still counted in full.
- **It counts high.** Every upload is counted as two operations, because a failed try is billed too and the job tries at most twice. The listing and the ledger's own writes are counted.
- **Every file is one request.** Multipart uploads cost several operations a file and leave unfinished parts that are billed as storage, so the job does not use them.
- **Nothing is deleted by the job.** Making room is a decision for a person.
- **31 days, not a calendar month.** The window slides, so it does not matter which day Cloudflare's month starts.

Every published file is immutable: a rebuild goes to a new version folder. So the job uploads each one with `Cache-Control: public, max-age=31536000, immutable`, and the Worker passes that header on. The few files that are replaced in place get five minutes.

What it cannot see: an upload made some other way, by the dashboard or another tool. Guard 3 sees those.

## Guard 3: the monitor, and the shut-off

Guards 1 and 2 cap what Facet's own code can cause. The monitor watches what the account was really billed for, whoever did it. A GitHub Actions job asks Cloudflare for the last 31 days of R2 use across the account, and compares it with the free allowance:

- **Under half of every allowance:** nothing happens.
- **Half or more of any:** the job fails, and GitHub mails the repository's owner. Nothing is turned off.
- **Four fifths or more of any:** the job also takes the Worker off its public address, and turns off the bucket's `r2.dev` address in case someone turned it on. The page then cannot load its manifest and draws its stand-in hills, as it does when the terrain is missing. Turning it back on is a person's decision: Workers & Pages, `facet-tiles`, Settings, Domains & Routes.

The job is scheduled for every hour, and GitHub does not keep to that. On its first day it ran the job once in thirteen hours. GitHub says scheduled jobs can be late when it is busy, and here they mostly are. So the monitor should be read as a check every few hours. That is enough for what it is for: guards 1 and 2 are the limits, and they do not wait for it. Running it on Cloudflare's own scheduler inside the Worker would keep to the hour, at the price of storing the account's API token on the Worker as well. Carson chose on 2026-12-18 to leave it on GitHub.

The Worker's deploy runs the same check first and refuses past four fifths, so a deploy cannot put back a Worker the monitor took down.

With guards 1 and 2 working, the monitor should never fire. It is there for what they cannot see: another bucket or project on the same account, an upload by hand, a change of plan.

The monitor does nothing until its token exists (the checklist below). Until then it runs, warns that it is not watching, and passes.

## What has run for real, and what has not

Everything was first run against the real account on 2026-12-17 and 2026-12-18:

- **The Worker** is deployed. From outside, it serves tiles with `Content-Encoding: br` and the year-long cache header, refuses query strings, other folders and writes, and Cloudflare's cache answers repeats on the `workers.dev` address.
- **The upload job** put up the whole terrain: 30,310 files, 3.30 GB, in 30,310 requests, with nothing refused and nothing retried.
- **The monitor's** usage query returns the account's real numbers. After the first upload they were 22% of free storage, 3% of free write operations and under 0.1% of free reads. Cloudflare's storage figure lags behind the bucket by some hours.
- **The shut-off has never been sent.** Its two requests are written from Cloudflare's API pages. Testing them means taking the Worker down, so they stay untested until someone decides an outage of a minute is worth knowing.

## Checklist for the Cloudflare account

Only the account's owner can do these.

1. **Stay on the free Workers plan.** It is the read cap. Nothing to click; just do not upgrade.
2. **Create the bucket `facet-tiles` and leave it private.** No custom domain. Under Settings, Public Development URL should say disabled, which is how a new bucket starts.
3. **Create the upload keys.** R2, Manage API Tokens: Object Read & Write, on `facet-tiles` only. Add them to the repository as the secrets `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`.
4. **Create one API token for the Worker and the monitor.** My Profile, API Tokens, Create Token, custom, all under Account: Workers Scripts, Edit; Workers R2 Storage, Edit; Account Analytics, Read. Add it as the secret `CLOUDFLARE_API_TOKEN`.
5. **Run the "Deploy tile Worker" workflow** from the Actions tab. Its log ends with the Worker's address.
6. **Run the "R2 usage" workflow** by hand once and read its three percentages.
7. **Add a budget alert at $1.** Manage Account, Billing, Billable Usage, Create budget alert. It stops nothing, and it only fires once money is owed, so it is the last line and not the first.
8. **Abort unfinished multipart uploads after a day.** R2, `facet-tiles`, Settings, Object lifecycle rules. The job never starts one, so this only cleans up after other tools.

If the account ever holds a second bucket, another Worker or another project, its use counts against the same allowances, the 100,000 requests a day included.
