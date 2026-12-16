# ADR 018: Storage and compute host

- **Status:** Accepted
- **Date:** 2026-12-16
- **Needed by:** M2

## Context

ADR 003 fixed the model: scheduled jobs compute files, the files sit in storage behind a CDN, and the browser only downloads them. It left the vendor open. This record picks where the files live and where the jobs run.

Until now the answer has been GitHub for everything. The client and the single M1 tile (1.1 MB) are committed to the repository and served by GitHub Pages. That stops working at M2, for three reasons:

- **Size.** The terrain pyramid for the whole range is far larger than one tile. The M1 tile stores about one byte per square meter. A box around the central Wasatch of roughly 40 km by 40 km would be on the order of 2 GB with its coarser levels. That is an estimate: the box is fixed in issue #45 and the encoding in ADR 010. GitHub Pages limits a published site to 1 GB.
- **Churn.** From M6 the conditions pipeline publishes new snapshot files every hour in a storm. Committing generated data to git keeps every old copy forever and makes the repository slower to clone each day.
- **Traffic shape.** The site is busiest during a storm. GitHub Pages has a soft bandwidth limit of 100 GB a month, and terrain tiles are the heaviest thing the site serves.

The project is run by one person with a budget close to zero, so the two numbers that matter are what storage costs at rest and what a busy day costs in downloads.

Prices and limits, read from each provider's own pages on 2026-12-15 and 2026-12-16:

| | Free allowance | Storage after that | Downloads (egress) | Limits that bite |
| --- | --- | --- | --- | --- |
| GitHub Pages | Free for public repositories | None to buy | Soft limit of 100 GB a month | 1 GB per site; files live in git |
| Cloudflare Pages | Free plan | None to buy | Not metered | 20,000 files per site, 25 MiB per file; every deploy is a whole-site upload |
| Cloudflare R2 | 10 GB, 1 million writes and 10 million reads a month | $0.015 per GB a month, rising to $0.0185 on 2027-01-01 | Free | Public production traffic needs a domain on the same Cloudflare account |
| Amazon S3 with CloudFront | 100 GB of transfer out a month across AWS | $0.023 per GB a month | About $0.09 per GB after the allowance | No ceiling on the bill |

Sources: [GitHub Pages limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits), [Cloudflare Pages limits](https://developers.cloudflare.com/pages/platform/limits/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [R2 public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/), [S3 pricing](https://aws.amazon.com/s3/pricing/).

## Options considered

1. **Stay on GitHub Pages for everything.** Nothing new to set up and nothing to pay. The terrain does not fit in 1 GB, generated data would pile up in git history, and a storm day could pass the bandwidth limit. It works for the demo and for nothing after it.
2. **Cloudflare R2 for data, with jobs on GitHub Actions.** Object storage with an S3-compatible API and no charge for downloads. The estimated terrain fits in the free 10 GB with room for months of snapshots, and cost does not move with traffic. Costs: a Cloudflare account that only Carson can create, an API token kept as a repository secret, a second host for the client to fetch from (which needs a cross-origin rule on the bucket), and a domain before the bucket's production address can be used.
3. **Cloudflare Pages for everything.** One host for the client and the data. The file-count and file-size limits fit a tile pyramid today, but every hourly snapshot would be a full site deploy, and the file count grows without end once snapshots are kept for replay.
4. **Amazon S3 with CloudFront.** The standard answer, with the most tooling. Storage costs about the same as R2. Downloads are charged per gigabyte past the allowance, so cost rises with traffic and has no upper bound. For a free site that is busiest on its best days, that is the wrong shape of bill.

## Decision

Facet's published data lives in a Cloudflare R2 bucket: the terrain pyramid and its manifest from M2, and every later pipeline's output. Pipelines and scheduled jobs run on GitHub Actions, where the project's checks already run, and upload to the bucket through R2's S3-compatible API.

The client itself stays on GitHub Pages. It is a few small files, it is deployed from the repository on every merge, and nothing about it is near a limit. It reads the address of the data from its configuration.

Carson chose R2 on 2026-12-15.

## Consequences

- **Easier:** data size stops being a design constraint for the foreseeable future, and a busy day costs the same as a quiet one. Generated files stay out of git. The upload step uses any S3 tool, so it is not tied to Cloudflare's own software.
- **Harder:** there are now two hosts and one secret. The bucket needs a cross-origin rule that allows the site to read it. The API token is scoped to the one bucket and stored only as a GitHub Actions secret.
- **A domain is needed for production.** A bucket's built-in `r2.dev` address is rate limited, is not cached, and is meant for development. Serving real traffic means attaching a domain that is managed in the same Cloudflare account. Until then the `r2.dev` address is enough to build and demo M2.
- **Files are immutable and versioned by path.** A rebuild writes to a new path and the manifest points at it, so files can be cached for a long time and a bad publish is undone by pointing the manifest back.
- **The M1 tile stays where it is** until M2's tiles replace it. It is small, and the render test reads it from the repository. (It was removed on 2026-12-16, once the client and the tests read from the pyramid.)
- **Free-tier headroom is finite.** 10 GB holds the estimated terrain several times over. Hourly snapshots kept forever would eventually pass it, at a few cents per extra gigabyte a month. The time model (ADR 014) should say how long snapshots are kept.
- **Leaving is cheap.** The data is plain files behind an S3-compatible API, and downloads are free, so moving to another store is a copy and one configuration change in the client.
- **Revisit if** Cloudflare changes R2's free allowance or starts charging for downloads, or if the client outgrows GitHub Pages, at which point moving it to Cloudflare Pages beside the data is a small change.
