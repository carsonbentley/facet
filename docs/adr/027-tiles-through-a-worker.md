# ADR 027: Tiles are read through a Worker, and the bucket is private

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M2

## Context

[ADR 018](018-storage-and-compute-host.md) put Facet's data in a Cloudflare R2 bucket and said production traffic would need a domain on the same Cloudflare account. Two things have changed since.

First, Facet has no domain, and buying one to serve a free portfolio project is a cost and a chore the project does not otherwise need.

Second, the project now has a hard requirement: it must never cost money. R2 has a free allowance and no spending cap. Storage and uploads are only ever spent by Facet's own upload job, so that job can refuse to pass a limit. Reads are different. A public bucket can be read by anyone, as often as they like, and each read that misses a cache is billed past ten million a month. On a domain, the defenses are cache rules, a firewall rule and one rate limit, and all of them slow a flood down without stopping it.

The numbers are on [the free-tier budget page](../architecture/pipelines/free-tier-budget.md).

## Options considered

1. **A public bucket on a custom domain.** What ADR 018 expected. Cloudflare's cache sits in front for free and there is no ceiling on honest traffic. It needs a domain, and reads have no hard cap: the only stop is a monitor that turns the bucket off after the fact, an hour late at worst.
2. **A public bucket on its `r2.dev` address.** No domain needed. Cloudflare says it is rate limited and for development only, nothing is cached, and no firewall rule applies. The weakest option on every count.
3. **A private bucket behind a Worker on `workers.dev`.** A small Worker reads the bucket through a binding and answers the page. No domain needed. The free Workers plan answers 100,000 requests a day for the whole account and then returns an error without billing, so reads of the bucket are capped by Cloudflare itself at about 3.1 million a month, under a third of the free allowance. The same cap is a ceiling on honest traffic, and there is one more small program to keep.

## Decision

The bucket is private and has no public address. The page reads tiles from a Worker at `facet-tiles.<account>.workers.dev`, which serves the bucket's `/terrain/` folder and nothing else, on the free Workers plan. Carson chose this on 2026-12-17.

## Consequences

- **Reads cannot leave the free allowance** while the account stays on the free Workers plan and the bucket stays private. This is the only option where the limit is enforced by Cloudflare and not by Facet noticing in time.
- **Traffic has a ceiling.** A first visit loads a few hundred tiles, so a few hundred new visitors a day is the most the site serves before tiles stop until midnight UTC. Browsers keep tiles for a year, so repeat visits are nearly free. For a portfolio project that is enough. A day on the front page of a news site would not be, and the page would show its stand-in hills.
- **There is code in the read path now.** ADR 003's model was files behind a CDN and nothing running. The Worker is a few dozen lines with no state, it only reads, and it is tested and deployed from the repository, but it is a program and it can be wrong.
- **The Worker is the place for rules.** It refuses query strings, other folders and writes, and it decides which sites may read from a browser. These were dashboard settings in option 1 and are now code under review.
- **This replaces one line of ADR 018,** that production needs a domain. The rest of that record stands.
- **Reversing it is small.** Attaching a domain to the bucket and pointing the client at it is a configuration change, and the upload job does not change. Doing so gives up the hard cap on reads, so it should come with a new answer to what stops a flood.
- **Revisit if** honest traffic reaches the daily limit, if Cloudflare changes the free Workers plan, or if the account is ever moved to the paid plan, which has no daily limit and so removes the cap.
