# Architecture decision records

One file per decision, named `NNN-short-title.md`, copied from [`000-template.md`](000-template.md). A record is never edited after it is accepted; a later decision supersedes it with a new record.

"Accepted" means the record is written and merged. "Decided" means the direction is set and the record still needs writing. "Proposed" is the current leaning. "Open" needs a benchmark or more thought.

| ADR | Decision | Position | Status | Needed by |
| --- | --- | --- | --- | --- |
| [001](001-webgpu-only.md) | Browser target | WebGPU only, no WebGL fallback, clear unsupported screen | Accepted | M0 |
| [002](002-raw-webgpu-typescript-wgsl.md) | Rendering stack | Raw WebGPU in TypeScript and WGSL; no three.js or CesiumJS | Accepted | M0 |
| [003](003-static-hosting-scheduled-jobs.md) | Hosting model | Static files plus scheduled jobs; no database or always-on server | Accepted | M0 |
| [004](004-standalone-project-boundary.md) | Project boundary | Standalone from the fly-fishing engine; no shared code or contracts | Accepted | M0 |
| [005](005-terrain-source-and-pipeline.md) | Terrain source and pipeline | Custom offline pipeline with GDAL over 3DEP and UGRC lidar | Accepted | M2 |
| [006](006-snow-model.md) | Snow model | The SNODAS daily grid for depth, water and new snow, drawn at its own kilometre of detail; SNOTEL sites as points and as the daily check; nothing simulated | Accepted | M6 |
| 007 | Lift and run status | Optional per-resort adapters; the score works without them | Decided | M10 |
| 008 | Backcountry ranking | None; factors are shown as layers only | Decided | M9 |
| [009](009-projection-and-grid.md) | Projection and grid | One local UTM 12N grid for all data | Accepted | M2 |
| [010](010-tile-addressing-and-encoding.md) | Tile addressing and encoding | Quadtree pyramid of 513-sample heightmap tiles; 16-bit heights at a 2 cm step, three-neighbor predictor, brotli | Accepted | M2 |
| [011](011-level-of-detail-changes.md) | Changing level of detail | Morph heights and slopes toward coarser levels by distance alone, in the shaders; selection by cell width on screen | Accepted | M3 |
| [012](012-layer-plug-in-contract.md) | Layer plug-in contract | One pipeline put together from the layers: each layer is a module that declares its name and legend, a piece of shader, its numbers and its files; geometry is drawn once | Accepted | M4 |
| [013](013-runs-drawn-into-tile-textures.md) | Run overlay technique | Runs and lifts are drawn into a texture for each tile by the client, from one file of lines, so they follow the terrain at any detail level | Accepted | M5 |
| [014](014-time-model.md) | Time model | Conditions are snapshots that never change, each named by the UTC time it is for, and one index file lists them; the page shows mountain time | Accepted | M6 |
| [015](015-shadows-from-horizon-maps.md) | Shadow technique | Horizon maps made by the pipeline: the skyline in 23 directions the sun can stand in, at places 16 m apart, looked up by the page and summed into hours of sun; no shadow maps | Accepted | M7 |
| 016 | Scoring model and weights | Weighted sum with hand-set, versioned weights; open status as a gate | Proposed | M8 |
| [017](017-openstreetmap-data-kept-apart.md) | OSM data separation | ODbL run and lift files kept apart from scores and conditions, joined by OpenStreetMap's own number; the page credits OpenStreetMap | Accepted | M5 |
| [018](018-storage-and-compute-host.md) | Storage and compute host | Data on Cloudflare R2, jobs on GitHub Actions, client on GitHub Pages | Accepted | M2 |
| [019](019-station-data-source.md) | Station data source | Public sources (SNOTEL, NWS API) as the base; Synoptic optional if approved | Accepted | M6 |
| [024](024-weather-archive.md) | Weather archive | Every hourly station pull is kept as it was received, in files that are never rewritten, in the storage bucket; nothing keeps only the latest | Accepted | M6 |
| [028](028-conditions-snapshot-format.md) | What a snapshot holds | One small grid for the whole box for each layer and moment, 500 m apart on the terrain's grid, packed as a tile is; every daily snapshot is kept and no job deletes one | Accepted | M6 |
| [029](029-wind-source-and-hours-kept.md) | Wind, and how many hours are kept | The HRRR model's wind as it is, labelled as a model's, in one file of three grids an hour; 30 days of hours on the slider and a summary of every day kept for good | Accepted | M6 |
| 025 | Modelled snowpack | SLF SNOWPACK run as a separate program by a scheduled job, for stations and virtual slopes; shown as modelled layers, never as stability | Decided | M11 |
| 026 | Offline copy on a phone | How the day's tiles and conditions are saved on the phone, how much, and when they are thrown away | Open | M12 |
| [020](020-normals-for-lighting.md) | Normals for lighting | Worked out by the client from each tile's own heights, one picture per level in a texture; the pipeline publishes none | Accepted | M3 |
| [021](021-easing-in-late-tiles.md) | Late tiles | Eased in over a quarter second from the shape of the tile they replace; the view at rest is unchanged | Accepted | M3 |
| [022](022-edge-normals-from-loaded-tiles.md) | Slopes on a tile's edge | Measured across the edge with samples of the tile beside it that the page already holds; the tile format is unchanged | Accepted | M3 |
| [023](023-walls-where-the-ground-ends.md) | Where the ground ends | A wall of one color down to a floor, made from the mesh as it is and the same at every level, so nobody sees under the ground | Accepted | M3 |
| [027](027-tiles-through-a-worker.md) | How tiles are read | Through a Worker on the free plan, from a private bucket; the plan's 100,000 requests a day is the cap on reads | Accepted | M2 |
