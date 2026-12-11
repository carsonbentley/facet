# ADR 002: Raw WebGPU with TypeScript and WGSL

- **Status:** Accepted
- **Date:** 2026-12-11
- **Needed by:** M0

## Context

[ADR 001](001-webgpu-only.md) fixes the graphics API. This record decides how close to that API the renderer is written.

Facet's rendering problem is narrow and unusual. It draws one very large heightfield, streamed as a quadtree of tiles, with data layers (slope, snow, wind, sun, runs) shaded on top of it. It does not need a general scene graph, a material system, model loading or animation. What it does need is exact control over three things that general engines hide: how tiles are selected and morphed between detail levels, how tile data is laid out and cached in GPU memory, and how layers contribute shader code to one terrain pass.

The repo is also a design portfolio. The decisions a reader should be able to find and question are the ones an engine would make silently.
