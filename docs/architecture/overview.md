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
