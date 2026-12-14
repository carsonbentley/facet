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

### World coordinates

The client works in one world space: X is east, Y is north, Z is up, and the unit is the meter. Elevation data already comes as easting, northing and height, so terrain needs no axis swap on its way to the GPU, and slope, aspect and sun math read the same way they do in the pipeline. The camera orbits a target point and is described by a distance, a compass bearing and an angle above the horizon.

### How a terrain tile is drawn

A tile is a heightmap: a square grid of ground heights, stored as one 32-bit float per sample and laid out like the source rasters, with row 0 at the north edge. The mesh has no vertex buffer. Vertex `n` is heightmap sample `(n % size, n / size)`, so the vertex shader works out its own east and north position from its number and reads its height from the heightmap texture. Only an index buffer is uploaded, and every tile of the same size can share it.

Depth is a 32-bit float buffer used in reverse: 1 at the near plane, falling toward 0 with distance, with no far plane. Floats are most precise near 0 and perspective crowds depth values near the camera, and the two effects cancel. Precision stays even from a few meters out to the far side of the range, which a mountain scene needs.

Data flow, file contracts and the scoring model each get their own page as they are written.
