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
| Desktop, plus a lower-detail mobile profile | Browsers without WebGPU (they get a clear unsupported screen) |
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
| Resort pipeline | Pull runs and lifts per resort, split runs into segments, attach terrain stats to each segment | Weekly | OpenStreetMap piste and aerialway tags, terrain tiles | Per-resort run and lift files, run overlay tiles |
| Conditions pipeline | Ingest snow and weather, resample onto the terrain grid, write timestamped snapshots | Hourly in storms, daily otherwise | SNODAS, SNOTEL, NWS gridded forecast, HRRR | Snow and wind tiles per snapshot, snapshot index |
| Scoring engine | Compute the powder score per run segment with its factor breakdown | With each conditions run | Resort files, conditions snapshot, status files, weights config | Per-resort score file per snapshot |
| Status adapters | Read open lifts and runs from one resort's site, where its terms allow | Every few minutes in season, per resort, optional | Resort websites | Per-resort status file, or nothing |
| Client | Stream and render terrain, draw layers, pick runs, show scores over time | In the browser | Every published file | Pixels |

### Client modules

- **Renderer core:** WebGPU device and surface, frame graph, camera, and the unsupported-browser screen.
- **Terrain streaming:** quadtree level of detail, tile selection by screen-space error, culling, a GPU tile cache, and tile decode in workers.
- **Layer system:** slope, aspect, elevation, snow, wind, sun, runs and scores are each a plug-in. A layer declares the files it needs, the GPU resources it owns and the shader chunk it contributes.
- **Sun and shadow:** sun position for any date and time, shadows over terrain, and the sun-exposure total that the scoring engine also needs.
- **Picking:** a GPU picking pass that maps a pixel to a run segment or a terrain point.
- **App shell:** mode switch, layer controls, time slider, run detail panel with the factor breakdown, attribution and disclaimers.

The renderer has its own pages: [what one frame does](renderer/frame.md) and [every coordinate space](renderer/coordinates.md). The sections below are the short version.

### World coordinates

The client works in one world space: X is east, Y is north, Z is up, and the unit is the meter. Elevation data already comes as easting, northing and height, so terrain needs no axis swap on its way to the GPU, and slope, aspect and sun math read the same way they do in the pipeline. The camera orbits a target point and is described by a distance, a compass bearing and an angle above the horizon.

World space is measured from a local origin, not from the map projection's own zero. Source data is in UTM meters, where a northing in the Wasatch is about 4,490,000. A 32-bit float, which is what the GPU works in, holds a number that large only to the nearest half meter, so terrain sent in raw map coordinates would visibly snap and shimmer. The loader subtracts an origin near the terrain (for M1, the tile's center) and keeps that origin in 64-bit numbers on the CPU, so a world position can always be turned back into a map coordinate.

### How a terrain tile is loaded

A tile is a folder with two files. `manifest.json` says where the tile is on the map, how many samples it has, how far apart they are, how the heights are packed and which source file they were cut from. `heights.bin` holds the packed heights. The client reads the manifest first and refuses a packing it does not know, so a format change fails loudly instead of drawing garbage.

The M1 packing stores each height as whole centimeters above a base height in 16 bits, keeps only the difference from the sample to the west, and gzips the result. Neighboring samples one meter apart differ by little, so the differences are small numbers that compress well: about 1.1 MB for a tile of 1025 by 1025 samples, against 4.2 MB as raw floats. The browser unpacks the gzip with its built-in `DecompressionStream` and a running sum along each row restores the heights. This packing is the M1 one. The lasting tile format is [ADR 010](../adr/010-tile-addressing-and-encoding.md), which the M2 pipeline writes.

If the tile cannot be loaded, the page draws stand-in hills and its caption says so. The caption otherwise names the place and credits the data source.

### How a terrain tile is drawn

A tile is a heightmap: a square grid of ground heights, stored as one 32-bit float per sample and laid out like the source rasters, with row 0 at the north edge. The mesh has no vertex buffer. Vertex `n` is heightmap sample `(n % size, n / size)`, so the vertex shader works out its own east and north position from its number and reads its height from the heightmap texture. Only an index buffer is uploaded, and every tile of the same size can share it.

The M1 tile is drawn whole, at full detail, from every distance: about 2.1 million triangles and a 25 MB index buffer. That is fine for one tile and is the cost that level of detail removes at M3.

### How the terrain is lit

Light needs to know which way each bit of ground faces, and the heightmap already holds that. For every sample, the vertex shader reads the neighbors on either side and works out the gradient: how fast the ground rises toward the east and toward the north, in meters per meter. On the tile's edge, where a neighbor is missing, it measures over one step instead of two. The gradient is blended across each triangle, and the fragment shader turns it into a surface normal, `normalize(-rise east, -rise north, 1)`. No normals are stored or uploaded. The gradient is also the quantity the slope-angle layer needs at M4, so that layer can reuse it.

The shading model is small on purpose:

- Ground color runs from blue-gray `(0.42, 0.52, 0.62)` at the tile's lowest point to near white `(0.94, 0.96, 0.98)` at its highest.
- Sunlight is `0.8 × max(normal · sun direction, 0)`: full on ground that faces the sun, none on ground that faces away.
- Sky light is `0.2 × (0.5 + 0.5 × normal.z)`: level ground sees the whole sky, a wall sees half of it. Without it, every slope turned away from the sun would be the same flat gray.
- The color is ground color times the sum of the two, worked out in linear light and encoded to sRGB at the end. A contour line every 50 m is drawn on top.

The sun direction is a per-frame uniform next to the camera matrix. Today two sliders set it, and it starts in the north-west at 45 degrees, the convention for shaded relief on maps. At M7 the date and time set it, through the same uniform.

Two things this model does not do yet. Ground does not cast shadows on other ground, which arrives with the horizon data at M7. And the normals follow the mesh, so when level of detail thins the mesh at M3, shading detail would thin with it unless normals move to a per-tile texture. That choice belongs to M3.

Depth is a 32-bit float buffer used in reverse: 1 at the near plane, falling toward 0 with distance, with no far plane. Floats are most precise near 0 and perspective crowds depth values near the camera, and the two effects cancel. Precision stays even from a few meters out to the far side of the range, which a mountain scene needs.

Data flow, file contracts and the scoring model each get their own page as they are written.
