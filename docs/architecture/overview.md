# Architecture overview

Facet is a free web app that renders the Wasatch in 3D from 1 m lidar and shows why a slope should hold good snow. Scheduled jobs compute data and publish static files, and the browser does all rendering with WebGPU. There is no database and no always-on server.

The app has two modes over the same terrain:

- **Resort mode** ranks in-bounds runs from 0 to 100 after a storm with a powder score, and shows the factor breakdown behind every score.
- **Backcountry mode** shades avalanche terrain by slope angle, aspect, elevation, new snow, wind loading and sun exposure. It never ranks terrain and links to the Utah Avalanche Center forecast.

## Design principles

1. **Static by default.** Every pipeline output is an immutable file on object storage. The client only ever does HTTP GETs.
2. **Explainable scores.** A score is never published without its per-factor contributions and the model version that produced it.
3. **Data, not advice.** The app shows terrain and conditions. Resort mode ranks only terrain the resort shows as open, and backcountry mode is not a forecast.
4. **Optional parts fail soft.** Lift and run status comes from per-resort adapters. When one breaks, runs are still scored and labelled "status unknown".
5. **Own the renderer.** The client is written directly against WebGPU in TypeScript and WGSL, with no three.js or CesiumJS and no WebGL fallback.
6. **Contracts are files.** Subsystems meet only at versioned file formats, so each pipeline and the client can be built, tested and replaced on its own.

## Scope

| In scope | Out of scope |
| --- | --- |
| A Wasatch box of about 100 km by 50 km at 1 m | Coverage outside the Wasatch |
| Wasatch resorts, in-bounds runs and lifts from OpenStreetMap | Ranking backcountry terrain |
| Snow, wind and sun as data layers with a time slider | An avalanche forecast or travel advice |
| Desktop, and a phone layout with touch controls and the day's data saved for use without signal | Browsers without WebGPU (they get a clear unsupported screen) |
| Anonymous, read-only use | Accounts, payments, user-generated content |

## System diagram

Each row is one pipeline from source to file. The static files are the only place subsystems meet, and dashed parts are optional: the system runs without them.

```mermaid
flowchart LR
  subgraph sources [Public sources]
    S1[Terrain data<br/>3DEP and UGRC lidar, NAIP, NLCD]
    S2[OpenStreetMap<br/>runs, lifts, routes]
    S3[Snow and weather<br/>SNODAS, SNOTEL, NWS, HRRR]
    S4[Resort websites<br/>lift and run status]
  end
  subgraph jobs [Scheduled jobs]
    J1[Terrain pipeline<br/>offline, run rarely]
    J2[Resort pipeline<br/>weekly]
    J3[Conditions pipeline<br/>hourly in storms<br/>runs the scoring engine]
    J4[Status adapters<br/>optional, per resort]
  end
  subgraph files [Static files: the contracts]
    F1[(Terrain tiles)]
    F2[(Run and lift files)]
    F3[(Timed snapshots<br/>snow, wind, scores)]
    F4[(Status files)]
  end
  C[WebGPU client]

  S1 --> J1 --> F1
  S2 --> J2 --> F2
  S3 --> J3 --> F3
  S4 -.-> J4 -.-> F4
  F1 -- terrain stats --> J2
  F2 -- run segments --> J3
  F4 -. open status .-> J3
  F1 --> C
  F2 --> C
  F3 --> C
  F4 -.-> C
```

## Subsystems

| Subsystem | Responsibility | Runs | Reads | Publishes |
| --- | --- | --- | --- | --- |
| Terrain pipeline | Mosaic and reproject lidar, build the heightmap quadtree, precompute slope, aspect and horizon data per tile | Offline, rarely | USGS 3DEP 1 m, UGRC lidar, NAIP imagery, NLCD tree canopy | Terrain tile pyramid and its manifest |
| Resort pipeline | Pull runs and lifts per resort, split runs into segments, attach terrain stats to each segment | Weekly | OpenStreetMap piste and aerialway tags, terrain tiles | Run and lift files; the client draws them onto the tiles ([ADR 013](../adr/013-runs-drawn-into-tile-textures.md)) |
| Conditions pipeline | Ingest snow and weather, resample onto the terrain grid, write timestamped snapshots. The snow is the SNODAS daily grid with SNOTEL beside it, and nothing is simulated ([ADR 006](../adr/006-snow-model.md)) | Hourly in storms, daily otherwise | SNODAS, SNOTEL, NWS gridded forecast, HRRR | Snow and wind tiles per snapshot, snapshot index, and an archive of every hourly pull |
| Scoring engine | Compute the powder score per run segment with its factor breakdown | With each conditions run | Resort files, conditions snapshot, status files, weights config | Per-resort score file per snapshot |
| Status adapters | Read open lifts and runs from one resort's site, where its terms allow | Every few minutes in season, per resort, optional | Resort websites | Per-resort status file, or nothing |
| Client | Stream and render terrain, draw layers, pick runs, show scores over time | In the browser | Every published file | Pixels |

### Client modules

- **Renderer core:** WebGPU device and surface, frame graph, camera, and the unsupported-browser screen.
- **Terrain streaming:** quadtree level of detail, tile selection by screen-space error, culling, a GPU tile cache, and tile decode in workers.
- **Layer system:** slope, aspect, elevation, snow, wind, sun, runs and scores are each a plug-in. A layer declares the files it needs, the GPU resources it owns and the shader chunk it contributes. The contract is [ADR 012](../adr/012-layer-plug-in-contract.md): one pipeline put together from the layers when the page starts, so the ground is drawn once however many are on.
- **Sun and shadow:** sun position for any date and time ([built](renderer/sun.md)), [shadows over terrain](renderer/shadows.md) read from skylines the pipeline publishes, and the sun-exposure total that the scoring engine also needs.
- **Picking:** a GPU picking pass that maps a pixel to a run segment or a terrain point.
- **App shell:** mode switch, layer controls, time slider, run detail panel with the factor breakdown, attribution and disclaimers.

The renderer has its own pages: [what one frame does](renderer/frame.md) and [every coordinate space](renderer/coordinates.md). The sections below are the short version.

### World coordinates

The client works in one world space: X is east, Y is north, Z is up, and the unit is the meter. Elevation data already comes as easting, northing and height, so terrain needs no axis swap on its way to the GPU, and slope, aspect and sun math read the same way they do in the pipeline. The camera orbits a target point and is described by a distance, a compass bearing and an angle above the horizon. Panning slides the target over the ground, and the target is kept on the terrain's surface.

World space is measured from a local origin, not from the map projection's own zero. Source data is in UTM meters, where a northing in the Wasatch is about 4,490,000. A 32-bit float, which is what the GPU works in, holds a number that large only to the nearest half meter, so terrain sent in raw map coordinates would visibly snap and shimmer. The loader subtracts an origin near the terrain (the middle of the built area) and keeps that origin in 64-bit numbers on the CPU, so a world position can always be turned back into a map coordinate.

### How terrain is loaded

Terrain is published as a pyramid of tiles at nine levels of detail ([ADR 010](../adr/010-tile-addressing-and-encoding.md)). The client reads the pyramid's `manifest.json` first, which lists the tiles that exist, and refuses a format it does not know, so a format change fails loudly instead of drawing garbage.

Each frame, the client walks the pyramid from its coarsest tile down and keeps splitting a tile into its four children until the tile's grid cells are at most 2 pixels wide on screen. Near ground is drawn from fine tiles and far ground from coarse ones. Tiles the view lacks are fetched in the background, and a tile stays on screen until every child that would replace it has arrived, so the picture is whole from the first tile and sharpens in place. The full account is in [Streaming and level of detail](renderer/streaming.md).

A tile is 513 by 513 heights, each stored in 16 bits as its difference from what three neighbors predict. The client decodes one in a single pass of about 2 ms, with no library, in a worker so that the page's own thread is left alone.

If the manifest cannot be loaded, the page draws stand-in hills and its caption says so. The caption otherwise names the place and credits the data source.

### How a terrain tile is drawn

A tile is a heightmap: a square grid of ground heights, stored as one 16-bit number per sample (whole steps above a base height, as in the tile's file) and laid out like the source rasters, with row 0 at the north edge. The mesh has no vertex buffer. Vertex `n` is heightmap sample `(n % size, n / size)`, so the vertex shader works out its own east and north position from its number and reads its height from the heightmap texture, turning the stored number into meters with the tile's base and step. Only an index buffer is uploaded, and since every tile of the pyramid is the same size, all of them share it.

Far from the camera the vertex shader moves each height toward the shape of the next coarser level, by distance alone, so that a tile and the finer tiles that replace it draw the same ground at the moment they are swapped ([changing level without a pop](renderer/streaming.md#changing-level-without-a-pop)). Neighbors drawn at different levels draw the same edge for the same reason. A finer tile that arrives after the camera is already close starts in the shape of the tile it replaces and is [eased in](renderer/streaming.md#a-tile-that-arrives-late) over a quarter of a second. Each tile also hangs a short skirt from its edges, which fills the odd pixel of sky that two meshes of different detail can leave between them. Ground with no data is not drawn at all. Where the ground ends, a wall closes it down to a floor a little below the lowest ground, so the built area is a solid block and nobody sees under it ([walls where the ground ends](renderer/streaming.md#walls-where-the-ground-ends)).

### How the terrain is lit

Light needs to know which way each bit of ground faces, and the heightmap already holds that. For a sample, the neighbors on either side give the gradient: how fast the ground rises toward the east and toward the north, in meters per meter. On the tile's edge, where a neighbor is missing, it is measured over one step instead of two. The surface normal follows from it, `normalize(-rise east, -rise north, 1)`.

The normals are worked out once, when a tile is loaded, and kept in a texture beside the heightmap ([ADR 020](../adr/020-normals-for-lighting.md)). The decode worker does it, off the page's thread (`client/src/terrain/normals.ts`). The texture holds the east and north parts of each normal as two signed bytes, and one picture for each level of detail the tile can be drawn at. A tile has no samples beyond its own edge, so the normals along its edges are measured again once the tile beside it is loaded, with that tile's samples ([slopes across a tile's edge](renderer/streaming.md#slopes-across-a-tiles-edge), `client/src/terrain/edges.ts`). Otherwise the light would differ a little from one side of an edge to the other, which showed as a faint line where tiles meet. For every pixel, the fragment shader reads the normal blended between the four samples around it, for the level drawn there and for the next coarser one, and mixes the two as the ground does. The slope-angle layer at M4 can take its slope from the same normal.

The shading model is small on purpose:

- Ground color runs from blue-gray `(0.42, 0.52, 0.62)` at the terrain's lowest point to near white `(0.94, 0.96, 0.98)` at its highest. Tiles drawn together share one height range, so the colors meet at their seams.
- Sunlight is `0.8 × sun light × max(normal · sun direction, 0)`: full on ground that faces the sun, none on ground that faces away. `sun light` is 1 by day and 0 once the sun is under the horizon, so at night the sky alone lights the ground.
- Sky light is `0.2 × (0.5 + 0.5 × normal.z)`: level ground sees the whole sky, a wall sees half of it. Without it, every slope turned away from the sun would be the same flat gray.
- The color is ground color times the sum of the two, worked out in linear light and encoded to sRGB at the end. A contour line every 50 m is drawn on top.
- A wall that closes the ground's edge is `(0.11, 0.14, 0.17)` all over, with no light and no contour lines.

The sun direction is a per-frame uniform next to the camera matrix, and how much light the sun gives is another beside it. The page opens with the light in the north-west at 45 degrees, the convention for shaded relief on maps. A switch changes it for the real sun at a date and a time of day in mountain time, worked out by the [sun module](renderer/sun.md) and fed through the same two numbers ([the light on the page](renderer/sun.md#the-light-on-the-page)).

Under the real sun, ground also stands in the shade of other ground: `sun light` is lowered to the share of the sun that shows above [the skyline the pipeline worked out for that place](pipelines/horizons.md), read from a texture ([cast shadows](renderer/shadows.md)). The map light casts no shadows.

One thing this model does not do: at the outer edge of the built area there is no ground beyond to measure a slope with, so normals there are measured one-sided.

Lighting is as fine as the heights. A tile is drawn where its cells are between 1 and 2 pixels wide, and every sample has its own normal. Sharper lighting would need finer heights, which is the next level down.

Depth is a 32-bit float buffer used in reverse: 1 at the near plane, falling toward 0 with distance, with no far plane. Floats are most precise near 0 and perspective crowds depth values near the camera, and the two effects cancel. Precision stays even from a few meters out to the far side of the range, which a mountain scene needs.

Data flow, file contracts and the scoring model each get their own page as they are written.
