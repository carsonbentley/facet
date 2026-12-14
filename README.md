# Facet

A free, WebGPU-only 3D terrain explorer for the Wasatch: backcountry avalanche terrain layers and an explainable in-bounds powder score.

**Live demo:** <https://carsonbentley.github.io/facet/> (needs a browser with WebGPU; see [ADR 001](docs/adr/001-webgpu-only.md) for which ones have it). Drag to orbit, scroll or pinch to zoom.

Status: early build. The demo draws a stand-in terrain of two hills while the pipeline for real Wasatch lidar is built. Nothing here is a forecast or travel advice.

## Docs

- [Architecture overview](docs/architecture/overview.md)
- [Roadmap](docs/roadmap.md)
- [Decision records](docs/adr/README.md)

## License

Code and docs are released under the [MIT License](LICENSE).

Data derived from OpenStreetMap, once published, is licensed separately under the ODbL and is credited to OpenStreetMap contributors.
