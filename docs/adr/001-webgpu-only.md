# ADR 001: WebGPU only

- **Status:** Accepted
- **Date:** 2026-12-11
- **Needed by:** M0

## Context

Facet renders 1 m lidar terrain for a 100 km by 50 km box in the browser. The renderer needs compute shaders (sun exposure, atmosphere lookup tables), storage buffers, and explicit control over how tiles are uploaded and cached on the GPU. The browser offers two graphics APIs: WebGL 2, which is everywhere, and WebGPU, which is newer.

The repo also exists to show how the system is designed. A renderer written twice, once per API, would double the surface area without adding anything a reader can learn from.

WebGPU support as of the gpuweb [implementation status](https://github.com/gpuweb/gpuweb/wiki/Implementation-Status) page (edited 2026-10-02):

| Browser | Platform | Status |
| --- | --- | --- |
| Chrome, Edge | Windows, macOS, ChromeOS | Shipped in 113 |
| Chrome | Android 12+ (ARM, Qualcomm, Intel GPUs) | Shipped in 121; some GPUs still pending |
| Chrome | Linux | Shipped in 144 (Intel Gen12+) and 147 (NVIDIA on Wayland); other setups behind a flag |
| Safari | macOS, iOS, iPadOS, visionOS | Shipped in version 26 |
| Firefox | Windows | Shipped in 141 |
| Firefox | macOS on Apple Silicon | Shipped in 145 (macOS 26+) and 147 (all versions) |
| Firefox | Linux, Android, Intel Macs | Nightly or behind a flag |

The people most likely to open Facet are skiers on a phone or laptop and engineers on a recent desktop browser. Both groups are covered by the shipped rows above.
