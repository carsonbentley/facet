# ADR 002: Raw WebGPU with TypeScript and WGSL

- **Status:** Accepted
- **Date:** 2026-12-11
- **Needed by:** M0

## Context

[ADR 001](001-webgpu-only.md) fixes the graphics API. This record decides how close to that API the renderer is written.

Facet's rendering problem is narrow and unusual. It draws one very large heightfield, streamed as a quadtree of tiles, with data layers (slope, snow, wind, sun, runs) shaded on top of it. It does not need a general scene graph, a material system, model loading or animation. What it does need is exact control over three things that general engines hide: how tiles are selected and morphed between detail levels, how tile data is laid out and cached in GPU memory, and how layers contribute shader code to one terrain pass.

The repo is also a design portfolio. The decisions a reader should be able to find and question are the ones an engine would make silently.

## Options considered

1. **Raw WebGPU in TypeScript, shaders in WGSL.** Every pipeline, bind group and buffer is created by Facet's own code. Most work up front, full control, nothing hidden. The amount of code is bounded because the renderer only has to draw terrain and a few overlays.
2. **three.js (WebGPU renderer).** Fast start, large community, cameras and math included. Its scene graph and material system are built for many independent meshes, so quadtree terrain with geomorphing and a shared tile cache would be written as custom code against internals that change between releases.
3. **Babylon.js.** Similar trade-off to three.js with a heavier engine and more built in. Same mismatch with a single streamed heightfield.
4. **CesiumJS.** Solves global terrain streaming already, including tile selection. That is exactly the part of the system this project sets out to design, and its tile formats and globe model are more than a 100 km regional box needs.
5. **A map library with a terrain mode (MapLibre GL, deck.gl).** Good at 2D tiles and draped vector data. Terrain is a secondary feature there, with little control over level of detail or per-pixel analysis shading.
