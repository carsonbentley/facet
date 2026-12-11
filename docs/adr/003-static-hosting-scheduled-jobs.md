# ADR 003: Static hosting with scheduled jobs

- **Status:** Accepted
- **Date:** 2026-12-11
- **Needed by:** M0

## Context

Facet shows data that changes on a known rhythm. Terrain changes almost never. Runs and lifts change a few times a season. Snow and weather change hourly at most, and the sources themselves publish on a schedule (SNODAS daily, HRRR hourly). Nothing in the product depends on who the visitor is: there are no accounts, no saved state and no writes from the browser.

The project is run by one person with a budget close to zero, and it should keep working during a storm, which is exactly when the most people look at it.

## Options considered

1. **Static files plus scheduled jobs.** Jobs run on a timer, compute everything, and publish immutable files to object storage behind a CDN. The browser only downloads files. Nothing runs between job runs.
2. **An API server with a database.** A backend answers queries such as "scores for this resort at this time" from a database. Flexible queries, but a server to run, secure, monitor and pay for, and a database that has to stay up on the busiest day.
3. **Serverless functions on demand.** Compute on request with no server to manage. Still needs a data store, adds cold starts, and cost grows with traffic instead of with data.
4. **Compute in the browser from raw sources.** No backend at all. The raw data is far too large and too awkward (GRIB2 weather grids, gigabytes of lidar) to fetch and process on a phone, and several sources do not allow cross-origin requests.

## Decision

Facet is a static site. Scheduled jobs compute every dataset and publish it as immutable, timestamped files. The client reads those files over plain HTTP GET. There is no application server and no database.

Which host runs the jobs and stores the files is a separate choice (ADR 018). This record fixes the model, not the vendor.

## Consequences

- **Easier:** hosting costs almost nothing and does not grow with traffic, because a CDN serves cached files. There is no server to patch and nothing to take down under load. Every published file can be opened and inspected, which makes the pipelines easy to test and the scores easy to audit.
- **Harder:** every question the client can ask has to be answered ahead of time as a file. Anything per-user (saved runs, personal weights) has no place to live. Data is only as fresh as the last job run.
- **Freshness is explicit.** Every snapshot carries its timestamp, and the client shows "as of" times instead of implying data is live.
- **Time as a file key.** Because old snapshots are never overwritten, the time slider and storm replay are plain file lookups (see the time model, ADR 014).
- **Jobs must be idempotent.** A rerun for the same inputs and timestamp writes the same files, so a failed or duplicated run is harmless.
- **Lift and run status is the edge case.** It changes in minutes, so it is the one place a short-lived file is overwritten in place, and it is optional by design (ADR 007).
- **Revisit if** a feature needs per-user state or queries that cannot be precomputed. The likely answer is a small separate service for that feature, leaving the static core as it is.
