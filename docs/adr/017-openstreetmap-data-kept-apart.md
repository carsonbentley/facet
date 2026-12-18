# ADR 017: OpenStreetMap data is kept apart, and credited

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M5

## Context

Resort runs and lifts come from OpenStreetMap. Its data is under the Open Database License (ODbL), and the rest of Facet is not: the code is MIT, the terrain is public-domain survey data, and the scores and conditions are Facet's own work from public sources.

The ODbL asks three things that matter here ([the license](https://opendatacommons.org/licenses/odbl/1-0/), [OpenStreetMap's own summary](https://www.openstreetmap.org/copyright)):

- **Credit.** Anything shown to the public that uses the data says so: "© OpenStreetMap contributors", with a link.
- **Share alike, for databases.** A database made from OpenStreetMap's, such as its runs moved onto Facet's grid, is itself under the ODbL when it is published.
- **Not for works made with it.** A picture drawn from the data, such as runs laid over terrain on the page, is a "produced work". It needs the credit, and it does not put the terrain or the code under the ODbL.

What has to be avoided is a file that mixes the two: OpenStreetMap's lines and Facet's scores in one database. That would put the scores under the ODbL as well, and nobody could then say which license a number was under.

## Options considered

1. **Kept apart, file by file.** Every file is either OpenStreetMap's data or not. Files of runs and lifts carry the ODbL and the credit inside them. Scores, conditions and terrain stats refer to a run by its OpenStreetMap number and are kept in files of their own. Costs a join in the client. Buys a plain answer to what is under which license.
2. **One file for each resort, with everything in it.** One fetch, no join. The whole file, scores and all, is then a database derived from OpenStreetMap's and under the ODbL. That is allowed, and it gives away control of Facet's own numbers for no gain.
3. **Another source for runs.** Resorts publish trail maps, not data. There is no open source with the coverage, and tracing a resort's map would break its copyright.

## Decision

OpenStreetMap's data is kept in files of its own. A file is either OpenStreetMap's or it is not, and none mixes the two.

- **Files of runs and lifts** say inside them that they are from OpenStreetMap, under the ODbL, and when the data was read. Each run and lift keeps its OpenStreetMap number.
- **Facet's own files** (terrain stats for a run, scores, conditions) name a run by that number and hold nothing copied from OpenStreetMap but the number.
- **The page credits OpenStreetMap** in its caption whenever runs or lifts are on screen, with a link.
- **The repository holds none of OpenStreetMap's lines.** The pipeline fetches them. What is committed is counts.

This has been the proposed direction since the project's first plan.

## Consequences

- **Easier:** the license of any published file is the license written in it. Removing OpenStreetMap, or adding a second source of runs, touches the run files and nothing else.
- **Harder:** the client joins two files by run number to show a run's stats or score. A run that OpenStreetMap renumbers, which happens when a mapper splits or redraws a way, loses its stats until the next pipeline run, so stats and runs are built in one pass from one reading of the data.
- **The run files are public under the ODbL** once they are published, and anyone may take them. That is the license working as meant.
- **Mistakes go upstream.** A wrong name or a missing run is fixed in OpenStreetMap, where everyone gets the fix, and reaches Facet at the next weekly pull. Facet keeps no list of corrections of its own.
- **Good manners with the servers.** The pull is one question a week to a public Overpass server, with a User-Agent that names the project.
- **Reversal:** option 2 is a change to what the pipeline writes and what the client reads. Revisit if the join proves a real cost on the page.
