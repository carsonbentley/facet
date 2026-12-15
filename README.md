# Facet

A free, WebGPU-only 3D terrain explorer for the Wasatch: backcountry avalanche terrain layers and an explainable in-bounds powder score.

**Live demo:** <https://carsonbentley.github.io/facet/> (needs a browser with WebGPU; see [ADR 001](docs/adr/001-webgpu-only.md) for which ones have it). Drag to orbit, scroll or pinch to zoom, and use the sliders to move the light.

Status: early build. The demo draws one real tile: Mount Baldy and its north face above Alta, about one kilometer on a side, from 1 m lidar. It is lit from a sun direction you can move with two sliders, tinted by height, with contour lines every 50 m. Nothing here is a forecast or travel advice.

## Docs

- [Architecture overview](docs/architecture/overview.md)
- [Roadmap](docs/roadmap.md)
- [Decision records](docs/adr/README.md)

## License

Code and docs are released under the [MIT License](LICENSE).

Elevation data is from the USGS 3D Elevation Program and is in the public domain, courtesy of the U.S. Geological Survey. Each tile's `manifest.json` names the exact source file it was cut from.

Data derived from OpenStreetMap, once published, is licensed separately under the ODbL and is credited to OpenStreetMap contributors.
