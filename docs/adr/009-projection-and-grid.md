# ADR 009: Projection and grid

- **Status:** Accepted
- **Date:** 2026-12-16
- **Needed by:** M2

## Context

Every dataset in Facet has to land on the same ground: lidar heights, ski runs from OpenStreetMap, snow grids, wind grids, and the visitor's own position. They arrive in different coordinate systems. If each layer kept its own, every comparison between two layers would need a conversion at draw time, and every conversion is a place for a layer to end up a few meters off the terrain it describes.

So the project needs one answer to two questions: which map projection are the published files in, and what grid are the tiles cut on?

The choice matters more here than in a typical web map, because Facet measures the terrain and does not only draw it. Slope is rise over run. If a "meter" in the grid is not a meter on the ground, every slope angle, every run length and every shadow is wrong by the same factor.

Facts that shape the choice:

- **The terrain source is already in UTM zone 12 north.** USGS 3DEP 1 m tiles covering the Wasatch are published in NAD83 / UTM 12N (EPSG:26912), in meters. The M1 tile was cut from them with no resampling (by the script `pipeline/m1-tile`, since removed with the tile). UGRC lidar is, with a few exceptions, in the same zone.
- **The Wasatch sits near the middle of the zone.** Zone 12 runs from 114°W to 108°W with its central meridian at 111°W. The central Wasatch is at about 111.6°W, roughly 50 km from that meridian, and the whole range is far from a zone edge.
- **The other sources are coarse.** SNODAS is a grid of about 1 km in latitude and longitude. HRRR is 3 km in its own conic projection. OpenStreetMap is points in latitude and longitude. All of them are resampled or converted by a pipeline anyway.
- **The GPU works in 32-bit floats**, which cannot hold a UTM northing of 4,490,000 m to better than half a meter. The client already handles this by measuring from a local origin ([coordinate spaces](../architecture/renderer/coordinates.md)).

## Options considered

1. **One local UTM 12N grid.** Publish everything in EPSG:26912 meters on one grid aligned with the source lidar. Distortion at the Wasatch is small and nearly constant: the grid's scale factor is about 0.99963, so a kilometer on the grid is about 37 cm shorter than on the ground, and grid north points about 0.4 degrees away from true north. The lidar is used sample for sample, with no resampling. Costs: ready-made web map layers, which are in Web Mercator, cannot be dropped in without reprojection, and the client needs a small conversion to and from latitude and longitude.
2. **Web Mercator (EPSG:3857).** The grid every slippy map and tile service uses, so basemaps, satellite imagery and existing tile tooling work unchanged. At 40.6°N its scale factor is about 1.32: a grid meter is about 0.76 m on the ground, and the factor changes by close to 1% from the south end of the range to the north. Every slope, distance and area would need a correction that depends on latitude, and forgetting it in one place gives slopes that are wrong by a third. All 1 m lidar would be resampled onto a grid it was not measured on, which blurs it.
3. **Geographic coordinates (latitude and longitude, EPSG:4326).** The native form of OpenStreetMap, SNODAS and GPS positions. Cells are not square: at this latitude a degree of longitude is about 85 km and a degree of latitude about 111 km. Heights are in meters and positions in degrees, so slope needs a conversion at every sample, and the lidar would again be resampled.
4. **Utah State Plane, Central zone.** A projection designed for this part of Utah, with distortion as low as UTM's. None of the source data is published in it, so everything would be resampled to gain nothing.

## Decision

All published Facet data uses one grid: NAD83 / UTM zone 12 north (EPSG:26912), in meters, with heights in meters above NAVD88. Tiles are cut on a grid aligned with the 1 m source lidar, so a terrain sample in a tile is a sample the survey measured.

Pipelines convert every other source into this grid before publishing. The client never reprojects layer data. It subtracts one local origin, stated in the manifest, to turn map coordinates into world coordinates.

Carson made this choice on 2026-12-15.

## Consequences

- **Easier:** a meter is a meter everywhere in the client and in the pipelines, to within 0.04%. Slope, aspect, run length and shadow math need no correction factors. Layers line up because they are produced on the same grid, not aligned at draw time. The terrain keeps the full detail of the survey.
- **Harder:** standard web map tiles cannot be used as they are. Imagery has to come from a source that can be reprojected by the pipeline, such as NAIP, which is itself distributed in UTM. Tools that assume Web Mercator tile numbering do not apply, so tile addressing is the project's own (ADR 010).
- **Latitude and longitude at the edges only.** The client needs the transverse Mercator formulas in two places: to place the visitor's GPS position on the map, and to show coordinates or build links to other maps. That is a few dozen lines with a test against known points, not a dependency.
- **Grid north is not true north.** The 0.4 degree difference is small enough to ignore when drawing a compass, but the sun's direction is computed from true north. The lighting and shadow code has to rotate it by the grid convergence, or state that it accepts the error. Done in [issue 156](https://github.com/carsonbentley/facet/issues/156): the sun's bearing is turned by the convergence at the middle of the box, −0.45 degrees ([the sun](../architecture/renderer/sun.md)).
- **The pipelines own reprojection.** Snow and weather grids are resampled onto UTM by the conditions pipeline, and run geometry is projected by the resort pipeline. These sources are coarse or sparse, so this is cheap, and it happens once per file instead of once per frame.
- **Datum details stay in the pipeline.** Sources tag the same grid in slightly different ways, such as NAD83(2011) and different geoid models for heights. The differences are centimeters, below what Facet draws, and they are handled where sources are mosaicked (ADR 005), not in the client.
- **One zone is enough, for one range.** Nothing in the Wasatch is near a zone boundary. Covering a range in another UTM zone would mean a second grid, each with its own origin. That is a real limit and an accepted one: Facet is a Wasatch project.
- **Revisit if** the project grows beyond what one UTM zone covers well, or if a layer that only exists in Web Mercator becomes important enough to justify reprojecting it in the client.
