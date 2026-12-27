# Roadmap

Thirteen milestones take Facet from an empty repo to a two-mode terrain explorer that also works on a phone, in about 8 to 11 months of part-time work. One of them, the modelled snowpack, is optional. Each milestone ends with something visible and has a written "done when", so progress is never a matter of opinion.

Efforts are rough part-time estimates. Exit criteria are tightened when a milestone starts.

## Phases

| Phase | Milestones | What exists at the end |
| --- | --- | --- |
| Foundation | M0, M1 | A deployed WebGPU page drawing one real Wasatch tile |
| Terrain | M2 to M4 | The whole range, streamed at any zoom, with slope, aspect and elevation layers |
| Resort and conditions | M5 to M8 | Runs and lifts on the terrain, snow and wind over time, and the powder score |
| Backcountry and polish | M9, M10 | Backcountry mode, status adapters and atmosphere |
| Snowpack and mobile | M11, M12 | Optionally, the modelled layers of the snowpack at a point; the whole app on a phone, with the day saved for use without signal |

M8 is the first point where the app answers "where should I ski today?". M3 is the deepest engineering.

## Milestones

### Foundation

| # | Milestone | Done when | Effort |
| --- | --- | --- | --- |
| M0 | Repo, docs skeleton, ADR template, CI, WebGPU hello-triangle | CI is green, the triangle renders on a deployed URL, ADRs 001 to 004 are merged | 1 week |
| M1 | One Little Cottonwood tile with lighting and an orbit camera | A real 1 m tile renders lit and can be orbited; screenshot in the docs | 1 to 2 weeks |

M0 and M1 are done. M0 closed on 2026-12-14 and M1 on 2026-12-15: the [live demo](https://carsonbentley.github.io/facet/) drew a real 1 m tile, lit, with an orbit camera, and the [screenshot](architecture/renderer/README.md#where-the-renderer-is-at-m1) is in the renderer docs.

### Terrain

| # | Milestone | Done when | Effort |
| --- | --- | --- | --- |
| M2 | Terrain pipeline for the whole Wasatch box, on a CDN | One command rebuilds the pyramid; manifest and tiles load from the CDN | 2 to 3 weeks |
| M3 | Quadtree level-of-detail streaming | Fly across the whole range with no cracks or visible popping, inside a written frame-time and memory budget | 4 to 6 weeks |
| M4 | Slope, aspect and elevation layers, plus the layer interface | Three layers toggle independently through the plug-in contract; slope bands at 30 to 35, 35 to 45 and 45+ degrees | 1 to 2 weeks |

M2 has built the pipeline and [run it on the whole range](architecture/pipelines/terrain-box.md): 30,308 tiles, 3.3 GB. They are [published](architecture/pipelines/terrain-box.md#publishing-it) to the storage bucket by one workflow, and the live demo [streams the whole range](architecture/renderer/streaming.md#where-the-tiles-come-from) from it by level of detail, which is M2's "done when". Loaded tiles are held to a [written memory budget](architecture/renderer/streaming.md#the-memory-budget), 512 MB on a laptop and 256 MB on a phone, which flights over the whole range's manifest stay inside. Tiles are fetched and decoded in workers, and a fast pan holds the [frame-time budget](architecture/renderer/streaming.md#the-frame-time-budget) on the page's thread. A change of level no longer pops: far ground is [morphed toward the coarser level](architecture/renderer/streaming.md#changing-level-without-a-pop) by distance, and a frame before and after a change differ in under 0.1% of their pixels. A tile that arrives late, as every tile does when the page opens, is [eased in](architecture/renderer/streaming.md#a-tile-that-arrives-late) over a quarter of a second. A pan faster than its tiles asks for them [where the camera will be](architecture/renderer/streaming.md#asked-for-where-the-camera-will-be) when they arrive. On a real GPU and a phone the page has been checked by eye and looks right. Frame times there have not been measured. M4's three layers, elevation, slope and aspect, are built to the [plug-in contract](architecture/renderer/layers.md) and [switch on and off independently on the page](architecture/renderer/layers.md#the-switches-and-the-legend), each with its legend.

### Resort and conditions

| # | Milestone | Done when | Effort |
| --- | --- | --- | --- |
| M5 | Resort runs and lifts draped on terrain, with picking | Every Wasatch resort's runs and lifts draw at all detail levels; clicking a run selects it | 3 to 4 weeks |
| M6 | Conditions pipeline: snow and wind tiles, time slider, and an archive of every hourly pull | The scheduled job has published snapshots for 7 days unattended; the slider scrubs through them; the archive holds every hour since its first run | 3 to 4 weeks |
| M7 | Sun and shadow by time of day | Shadows match a reference photo for a known date and time; sun-exposure totals export for scoring | 2 to 3 weeks |
| M8 | Powder score v1 and run detail panel | Runs are colored by score after a real storm and the panel shows every factor's contribution | 3 to 4 weeks |

M5 has started with its data: [every resort's runs and lifts](architecture/pipelines/resort-runs.md) are pulled from OpenStreetMap onto the terrain's grid, 2,064 runs and 179 lifts, and kept apart from Facet's own data ([ADR 017](adr/017-openstreetmap-data-kept-apart.md)). The page [draws them on the ground](architecture/renderer/layers.md#the-runs-layer) as a layer, from a picture it makes for each tile ([ADR 013](adr/013-runs-drawn-into-tile-textures.md)), and a [click on a run](architecture/renderer/layers.md#picking-a-run) picks it and names it. Tested with made-up lines. The real lines have been drawn on the Alta test area off the page, and not yet looked at on the live page. A run's vertical drop and steepness are still to come.

**The weather archive starts before the rest of M6.** Every hourly pull of station and weather data is kept from the first run, and no job keeps only the latest reading (decided 2026-12-16). A reading that was never saved cannot be had later: the National Weather Service API keeps about seven days of station observations, and the ridge-top and upper-mountain stations in the box are only there ([ADR 019](adr/019-station-data-source.md)). SNOTEL keeps its own full history, and the HRRR weather model's files stay in NOAA's public archive, so those two can be fetched again for past dates. The archive is what lets a later layer show the season so far, such as dry spells and the dates each layer of snow was buried, and it is the input the modelled snowpack (M11) runs on. Its job is therefore the first piece of M6 to be built, ahead of M4 and M5 if need be, now that [ADR 024](adr/024-weather-archive.md) says what is pulled and where the files are kept: every pull as it was received, in the storage bucket.

**The snow itself is somebody else's measurement.** Depth, water and new snow come from SNODAS, the National Weather Service's daily snow grid, and the SNOTEL sites are drawn beside it as points ([ADR 006](adr/006-snow-model.md)). Facet simulates nothing. The grid is new once a day and knows the snow to about a kilometre, [within 8 cm of the stations](benchmarks/snodas-against-snotel.md) on the day it was checked, and the map says so. A day's snow reaches the page as [one small grid for the whole box](benchmarks/snapshot-format.md), 16 to 22 kB for depth, and every day is kept ([ADR 028](adr/028-conditions-snapshot-format.md)). [The conditions job](../pipeline/conditions/README.md) makes them, a few hours after SNODAS posts each day.

**The wind is a weather model's, and says so.** It comes from HRRR, NOAA's hourly model, whose cells are 3 km wide. [Measured against 58 stations in the box](benchmarks/wind-source.md), it is close on open ridges, 3 to 6 m/s too low on the summits and far too high in the trees, and the stations are too few and too sheltered to make a field of their own. So the map shows the model as it is, with the stations as points beside it ([ADR 029](adr/029-wind-source-and-hours-kept.md)). An hour of wind is one 17 kB file. The slider holds the last 30 days of hours, and [a summary of each day](../pipeline/conditions/README.md) is kept for good: the mean wind, the mean speed and the strongest gust of the same 24 hours as the day's new snow, with the model's difference from every station that reported. On 2026-12-24 that was 58 stations: the model read 5.5 m/s on Mount Baldy where the mast read 10.9, and was the higher of the two in the trees, as the first measurement said.

### Backcountry and polish

| # | Milestone | Done when | Effort |
| --- | --- | --- | --- |
| M9 | Wind-loading and sun layers, routes and trailheads, UAC link | Backcountry mode ships with disclaimers and no ranking anywhere | 2 to 3 weeks |
| M10 | Status adapters, atmosphere, performance budget | At least one resort adapter runs and fails soft; the frame-time and memory budgets hold with every layer on | 2 to 3 weeks |

### Snowpack and mobile

Two milestones were added on 2026-12-16. They keep the numbers after M10 so that nothing already written is renumbered. A milestone's number is its name; [the order](#why-this-order) is below.

| # | Milestone | Done when | Effort |
| --- | --- | --- | --- |
| M11 | Modelled snowpack (optional) | The scheduled job models the layers of the snowpack at each station and on virtual slopes from the season's first snowfall to today; a point on the map shows its modelled layers; the model has been compared with observed snow pits | 3 to 5 weeks |
| M12 | Mobile | On a phone the camera moves by touch, panels sit in a sheet at the bottom of the screen, every view stays inside the phone's memory budget, and the day's tiles and conditions saved at home open at a trailhead with no signal | 2 to 3 weeks |

**M11 runs a snow model that already exists.** [SNOWPACK](https://snowpack.slf.ch/), from the Swiss snow and avalanche research institute SLF, works out the layers of a snowpack from weather alone: which layer fell when, what its grains have turned into, where crusts and weak layers sit. It is open source under the LGPL version 3 and is run as a program of its own by a scheduled job, never linked into Facet's code, so Facet's MIT license is untouched. Its weather comes from the archive that M6 starts, read and gap-filled by SLF's MeteoIO library, which ships with it. A station rarely measures sunlight, so that is mostly estimated. A snowpack remembers the whole winter, so each run has to start at the first snowfall: station readings from before the archive began are gone, and that gap is filled from the HRRR model's files, which NOAA keeps back to October. What is shown is the model's layers, labelled as modelled, and never a statement about stability. The milestone is optional: no other milestone waits on it, and M8's score works without it.

**M12 makes the phone a first-class screen.** Until now the phone was a lower-detail profile at the end of M10. It is its own milestone because a phone is where the map is used on the day: in the car park, with gloves on, often with no signal. That needs touch controls for the camera, a layout that keeps the map whole and puts panels in a sheet at the bottom, limits on memory and battery, and a copy of the day's tiles and conditions kept on the phone. A phone whose browser has no WebGPU gets the same clear message as any other ([ADR 001](adr/001-webgpu-only.md)). Drawing fewer pixels so that a view fits the phone's tile budget ([issue 74](https://github.com/carsonbentley/facet/issues/74)) moves here from M10.

## Why this order

- **Terrain before data.** Every later layer is drawn on the terrain and sampled from it, so the tile pipeline and streaming come first.
- **The layer interface arrives with the first three layers (M4).** Slope, aspect and elevation are cheap to compute, which makes them the right test of the plug-in contract before snow, wind and runs depend on it.
- **Runs before conditions.** The resort pipeline (M5) fixes stable run-segment ids. Scores are keyed by those ids, so they have to exist before anything is scored.
- **Sun before score.** Sun exposure since the storm is a scoring factor, so M7 lands before M8.
- **Resort mode before backcountry mode.** Backcountry mode reuses the same factors as layers and adds no new pipeline, so it is cheap once resort mode works.
- **The modelled snowpack after the snow data, and off the main line.** It needs M6's archive and its station files, and nothing needs it. It can be built any time after M6, or not at all.
- **Mobile after the map shows conditions.** A phone layout is designed around the panels it has to hold, and the offline copy around the files a day needs. Both are known once M6 has put conditions on the map, so M12 comes after M6 and is best after M8, when the score panel exists.
- **Polish last.** Status adapters are optional by design and atmosphere is visual only. Neither blocks the product, so both wait for M10.

## How work lands

- Every milestone is a GitHub milestone, and every task in it is one issue, one branch and one pull request, merged with a merge commit.
- The decision records a milestone needs (see the "Needed by" column in [`adr/README.md`](adr/README.md)) merge before its code does.
- From M1 on, code and doc changes interleave, with screenshots and benchmark numbers added to the docs as each milestone closes.
