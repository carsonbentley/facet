# Facet

A free, WebGPU-only 3D terrain explorer for the Wasatch: backcountry avalanche terrain layers and an explainable in-bounds powder score.

**Live demo:** <https://carsonbentley.github.io/facet/> (needs a browser with WebGPU; see [ADR 001](docs/adr/001-webgpu-only.md) for which ones have it). Drag to orbit. Right-drag, Shift-drag, drag two fingers or press the arrow keys to move across the terrain. Scroll or pinch to zoom, and use the sliders to move the light.

Status: early build. The demo streams a test area at Alta, in upper Little Cottonwood Canyon: 21 square kilometers of 1 m lidar, cut into 124 tiles at nine levels of detail. The page fetches only the tiles the view needs, coarse ones first, and swaps in finer ones as you zoom in. The corner of the page says how many tiles are on screen and how detailed they are. The ground is lit from a sun direction you can move with two sliders, tinted by height, with contour lines every 50 m. Nothing here is a forecast or travel advice.

## Docs

- [Architecture overview](docs/architecture/overview.md)
- [Roadmap](docs/roadmap.md)
- [Decision records](docs/adr/README.md)

## License

Code and docs are released under the [MIT License](LICENSE).

Elevation data is from the USGS 3D Elevation Program and is in the public domain, courtesy of the U.S. Geological Survey. The terrain's `manifest.json` names the surveys it was built from.

Data derived from OpenStreetMap, once published, is licensed separately under the ODbL and is credited to OpenStreetMap contributors.
