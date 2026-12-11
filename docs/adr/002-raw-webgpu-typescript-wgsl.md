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

## Decision

The client is written directly against the WebGPU API in TypeScript, with shaders in WGSL. No rendering engine, scene graph or map library is used.

Small, single-purpose utilities are allowed where they are not a design decision in disguise, for example a matrix and vector math library. Anything that owns the device, the frame or the draw calls is not.

## Consequences

- **Easier:** tile selection, GPU memory layout and the layer shader contract are plain code in this repo, so they can be documented, benchmarked and changed. There is no engine upgrade that can break the renderer.
- **Harder:** everything an engine gives for free has to be written: camera controls, frustum culling, resource lifetime, a frame graph, picking, text and UI overlays. The first visible result takes longer, which is why M0 and M1 are deliberately tiny (a triangle, then one tile).
- **Scope guard:** the renderer draws terrain, overlays and sky. If a feature needs general mesh rendering or model loading, that is a signal to question the feature before growing the renderer.
- **WGSL only.** Shaders are written in WGSL directly, with no cross-compilation step. Layers contribute WGSL chunks that are assembled into the terrain shader (see the layer contract, ADR 012).
- **Revisit if** the renderer core, outside terrain and layers, grows past what one person can hold in their head, or if a milestone stalls on engine plumbing instead of on terrain or data problems.
- **Reversing this** means porting to an engine. The pipelines and file contracts would not change, because they do not depend on how the client draws.
