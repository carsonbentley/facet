# ADR 024: The weather archive, and where it is kept

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M6

## Context

Carson decided on 2026-12-16 that every hourly pull of station and weather data is kept from the first run, and that no job keeps only the latest reading. The archive is what a later layer needs to show the season so far, and it is the input of the modelled snowpack ([roadmap](../roadmap.md), M11).

It cannot wait for the rest of M6:

- **A reading that was never saved cannot be had later.** The National Weather Service API keeps about seven days of station observations ([ADR 019](019-station-data-source.md)). The ridge-top and upper-mountain stations in the box are only there.
- **Most of those stations reach the weather service through MesoWest,** which stops showing current data after 2026-12-31. Whether they keep flowing after that is not stated anywhere. If they stop, what was saved before is all there will be.

This record says what is pulled, how the files are laid out, and where they live. The job itself is [issue 109](https://github.com/carsonbentley/facet/issues/109).

Sizes below were measured on 2026-12-17. A hundred weather service stations in the box stand above 7,000 ft, and 79 of them returned readings: 224 an hour between them. One pull of the last three hours is 2.7 MB as the weather service sends it, 70 kB gzipped and 37 kB as xz. A pull every hour is then about 320 MB a year. SNOTEL's 23 sites add about 2 kB a pull, under 20 MB a year.

## Options considered

What is kept:

1. **The answers as they were received.** Each pull is saved whole, compressed. A mistake in a parser written later costs nothing, because the answer it should have read is still there. It is larger than the readings alone, and a reader has to drop readings that two pulls both hold.
2. **One tidy table that each pull adds to.** Small and easy to read. Every pull rewrites a file, a parser's mistake is baked in for good, and a field nobody thought to keep is lost.

Where it is kept:

1. **A `data` branch in the Facet repository.** The job commits each pull to a branch that holds nothing else. Free, with no account, secret or allowance involved, and public. The repository grows by a third of a gigabyte a year, which every normal clone downloads.
2. **The R2 bucket.** Where [ADR 018](018-storage-and-compute-host.md) puts Facet's data. A third of a gigabyte a year of the free 10 GB. Each hourly upload is counted by the upload guard like any other, and costs about forty of the month's million free write operations, most of them the guard listing the bucket. The bucket is private ([ADR 027](027-tiles-through-a-worker.md)), so the files cannot be browsed.
3. **A repository of its own.** Keeps the main repository small. Needs a second repository and a token stored as a secret before the first pull.

## Decision

Every pull is saved as it was received, in a file that is never rewritten, in the R2 bucket under `weather/`. Carson chose the bucket on 2026-12-17.

**What is pulled, every hour:**

- **National Weather Service observations** for the stations in the box above 7,000 ft, from a list kept in the repository (`pipeline/weather/stations.json`). Each pull asks for the last three hours, so a run that GitHub starts late or skips once leaves no gap. After a longer break the job asks for everything since its last run that succeeded.
- **SNOTEL hourly values** for the sites in the box: snow depth, snow water, air temperature and precipitation. SNOTEL keeps its own history, but its hourly values are corrected later, and the archive holds them as they were first published, which is what the page showed that day.

The HRRR model's files stay in NOAA's public archive and can be read again for any past date, so they are not copied.

**The layout:**

    weather/<source>/<year>/<month>/<day>/<hour><minute>.json.xz

in UTC, for example `weather/nws/2026/12/18/0043.json.xz`. A file holds the time of the pull and, for each request, the address asked, the status that came back and the answer's body as text. A request that failed is in the file with its error, so a gap in the readings is on record as a gap. A source that is down leaves a file of failures and never fails the run (ADR 019).

**The upload** goes through the upload guard, `pipeline/publish/publish.py`, and no other way ([the free-tier budget](../architecture/pipelines/free-tier-budget.md)).

## Consequences

- **The archive is with the rest of Facet's data,** and the conditions pipeline of M6 reads it from where it will write its own output.
- **It spends from the free allowance, a little.** About 0.34 GB of storage a year against a cap of 8 GB that two versions of the terrain take 6.6 GB of, and about 30,000 write operations a month against a cap of 500,000. The guard refuses an hourly upload like any other if a cap would be passed, and then the readings of that hour are lost after seven days. So the storage cap is the thing to watch: after about three years, or sooner with a third terrain version, old months have to be packed smaller or moved.
- **Nobody outside can read it.** The Worker serves the terrain folder only. That is right for raw answers nothing on the page reads. What the page shows will be made from the archive by the conditions pipeline and published as files of its own.
- **Readers must merge.** Three-hour pulls every hour hold each reading three times. Anything that reads the archive keeps one of each station and time. That is the price of never leaving a gap.
- **A break of up to seven days mends itself.** The job works out how far back to ask from its last run that succeeded, and the weather service still has seven days.
- **GitHub's schedule is not exact.** Scheduled runs can start late when GitHub is busy, and scheduled workflows in a public repository are switched off after 60 days without activity in it ([GitHub's documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)). The three-hour window covers the first. The second needs the repository to stay active, which it is while it is being built.
- **The hourly upload waits for a terrain upload,** since the two share one queue so that neither counts the bucket without the other. A terrain build takes about two hours, and the next pull asks for all of them.
- **Moving it is a copy.** The files are plain and never change. Revisit when `weather/` passes 1 GB, or if Cloudflare changes the free allowance.
- **Not decided here:** filling in October to mid December from NOAA's MADIS archive, which is about 57 GB to download and filter for a few megabytes kept.
