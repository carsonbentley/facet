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

## Options considered

1. **WebGPU only.** One renderer, written against the modern API. Compute shaders and storage buffers are available everywhere the app runs. Browsers without WebGPU see a clear "not supported" screen with the list of browsers that work.
2. **WebGPU with a WebGL 2 fallback.** Reaches every browser. Costs a second rendering path with no compute shaders, so sun exposure and atmosphere would need a different implementation or would be missing in fallback mode. Every renderer feature would be built and tested twice.
3. **WebGL 2 only.** Reaches every browser with one code path. Gives up compute shaders and modern resource binding, and builds the project on the API that browsers are moving away from.
4. **A library that abstracts both (three.js, Babylon.js).** Gets a fallback for free. Hides the device, pipeline and resource decisions that this project is meant to make and explain. Covered separately in ADR 002.

## Decision

Facet targets WebGPU only. There is no WebGL fallback. A browser without WebGPU gets an unsupported screen that names the browsers that work, and nothing else loads.

Mobile is a supported target with a lower-detail profile (smaller tile cache, lower screen-space error budget), not a separate renderer.

## Consequences

- **Easier:** one rendering path to build, test and document. Compute shaders can be used freely, including for the sun-exposure factor that the powder score depends on.
- **Harder:** some visitors cannot use the app today, mainly Firefox on Linux and Android, Chrome on unlisted Android GPUs, and older Safari. The unsupported screen has to be good, because for those visitors it is the whole product.
- **Ruled out:** supporting browsers that will never ship WebGPU, and any feature design that assumes a fallback exists.
- **Feature detection, not user-agent sniffing.** Support is decided by whether `navigator.gpu.requestAdapter()` returns an adapter, so new browsers work the day they ship.
- **Revisit if** a milestone needs a WebGPU feature that a shipped browser lacks. The answer then is an optional feature check for that layer, not a second renderer.
- **Reversing this** would mean adding a WebGL 2 path behind the layer interface. The cost grows with every layer written, so the decision is cheap to reverse now and expensive after M4.
