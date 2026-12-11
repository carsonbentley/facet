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
