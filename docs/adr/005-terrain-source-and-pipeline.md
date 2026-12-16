# ADR 005: Terrain source and pipeline

- **Status:** Accepted
- **Date:** 2026-12-16
- **Needed by:** M2

## Context

Everything Facet draws sits on the terrain, and most of what it computes is read from the terrain: slope, aspect, elevation bands, shadows, and the statistics attached to each ski run. A run that is 35 degrees for forty meters and 28 for the rest is a different run from one that averages 30, and only data at about one meter can tell them apart. The terrain is the product, not a backdrop.

Three constraints come from decisions already made:

- **The client is a static site** (ADR 003). Terrain has to exist as files that are computed ahead of time and fetched with plain HTTP GET.
- **The renderer is written by hand** (ADR 002). It needs heights in a format it controls, on a grid it controls, with no SDK between the file and the GPU.
- **The project costs close to nothing to run.** A per-request fee or an API key that can be revoked is a risk a portfolio project should not carry.

The data exists and is free. The USGS 3D Elevation Program (3DEP) publishes bare-earth elevation models at 1 m from airborne lidar as cloud-optimized GeoTIFFs in a public bucket, in the public domain. The Utah Geospatial Resource Center (UGRC) publishes the state's own lidar projects, several of them at 0.5 m along the Wasatch Front ([UGRC lidar](https://gis.utah.gov/products/sgid/elevation/lidar/)).

Cutting the single tile for M1 (with the script `pipeline/m1-tile`, since removed with the tile) showed what working with this data is really like:

- **One place can have several lidar projects.** Three projects cover the 10 km cell around Alta. They were flown in different years and seasons.
- **A project's footprint is not its coverage.** The 2020 statewide project lists that cell and holds no data over Alta. A pipeline that trusted the index would have produced a hole in the middle of Little Cottonwood Canyon.
- **Season matters.** A flight over snow measures the snow surface, not the ground. The 2023 Forest Service project was flown from July to September and was chosen for that reason.
- **The files can be read in pieces.** Because the source is a cloud-optimized GeoTIFF, the M1 script downloaded only the square it needed. A full rebuild does not need the whole archive on disk.
- **The source grid is already the right grid.** 3DEP 1 m tiles are in UTM zone 12 north, the grid the project uses (ADR 009). The M1 tile was cut with no resampling at all, and 2,000 samples read back from the source matched to the rounding step.

## Options considered

1. **A custom offline pipeline over the public lidar.** A set of scripts that choose a source for every part of the range, mosaic it, build a tile pyramid and write a manifest. Costs the work of building and testing it, which is the M2 milestone. Buys full control of resolution, format, grid and provenance, no fees, no keys, and derived layers (slope, aspect, horizons) computed from the same samples the renderer draws.
2. **A hosted terrain service** such as Mapbox Terrain-RGB, Cesium World Terrain or MapTiler. Nothing to build. The heights are global products, several meters to tens of meters per sample at best, in Web Mercator, behind an API key with usage pricing and display terms. Terrain that coarse cannot show the pitch of a single run, and the service could change price or terms at any time.
3. **A ready-made tiler** such as `gdal2tiles`, `rio-rgbify` or a quantized-mesh builder, run over the same lidar. Less code than option 1. Each one fixes a tile format, a tiling scheme (usually Web Mercator) and an image encoding chosen for other renderers, so the client would be built around someone else's format, and the format decision (ADR 010) would be made by the tool instead of by a benchmark.
4. **The 10 m national elevation model.** One small download covers the whole range. Too coarse for run-level slope, and the same objection as option 2.

## Decision

Facet builds its terrain with its own offline pipeline. The pipeline reads public bare-earth lidar elevation models, writes the tile pyramid and its manifest as static files, and is run by hand or by a job when the sources change, which is rare.

- **Primary source:** USGS 3DEP 1 m elevation models, read from the public bucket as cloud-optimized GeoTIFFs.
- **Secondary source:** UGRC lidar products, used where they are better than 3DEP for a given place: newer, flown without snow, or filling a gap.
- **One source per place, chosen on purpose.** The pipeline does not blend overlapping projects. A checked-in source list names which project supplies each part of the range and why, and names any gap that is left (issue #45).
- **Tooling:** GDAL, used through the `rasterio` Python package, which ships GDAL inside its wheels. A rebuild needs Python and `pip`, with no system GIS install.

## Consequences

- **Easier:** every height on screen can be traced to a named survey, a flight date and a file, and the manifest carries that provenance. Slope and aspect layers come from the same samples the mesh is built from, so a layer can never disagree with the ground it is drawn on. The tile format is free to be whatever the benchmark says is best (ADR 010).
- **Harder:** the pipeline is the project's to build, test and keep working. Choosing sources is manual work that has to be redone when a new lidar project is published.
- **Coverage is checked, never assumed.** Because an index can list a tile that is empty, the pipeline reads the data and fails loudly on nodata inside the box instead of writing a hole.
- **Seams are a known cost.** Where two projects meet, the ground can step by a few centimeters to a few decimeters. Picking one source per place puts each seam in a known spot, where it can be measured and reported, and smoothed later if it shows.
- **Rebuilds are reproducible.** The same source list and the same code write byte-identical tiles, as the M1 script already does, so a rebuild can be verified by hash.
- **Bare earth only.** The tiles hold the ground without trees or buildings. Tree cover comes from a separate layer (NLCD canopy) when a later milestone needs it.
- **The range is bounded.** This approach works because the Wasatch box is small enough to survey by hand. Extending Facet to another range means doing the source survey again for that range.
- **Revisit if** a single statewide product appears that is newer and gap-free over the whole box, which would turn the source list into one line, or if the pipeline's upkeep starts to crowd out the renderer work.
