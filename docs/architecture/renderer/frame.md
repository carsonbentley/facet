# Frame

What happens between page load and one drawn frame. File names are under `client/src/`.

## Startup

1. **Get a device** (`gpu/device.ts`). The page asks the browser for a WebGPU adapter, then a device, then a canvas context, and configures the canvas with the browser's preferred color format. Support is decided by trying, never by reading the browser's name ([ADR 001](../../adr/001-webgpu-only.md)). Each step that can fail has its own reason (`no-webgpu`, `no-adapter`, `no-device`, `no-context`), and the unsupported screen says which one happened.
2. **Load the terrain** (`terrain/tile.ts`). The manifest and packed heights are fetched and decoded into a heightmap in world coordinates. If that fails, stand-in hills are used and the caption says so.
3. **Create the renderer** (`terrain/renderer.ts`). The shader is compiled, the pipeline and bind groups are built, and the heightmap texture and index buffer are uploaded. This happens once.
4. **Place the camera and the sun** (`terrain/view.ts`, `lighting/sun.ts`) and attach the controls.

## When a frame is drawn

Nothing on screen moves by itself, so there is no loop that redraws 60 times a second. A frame is requested when the canvas changes size, the camera moves or the sun moves. Requests are collapsed: many changes before the next display refresh draw one frame. An idle page uses no GPU time, which matters on a laptop battery and on a phone.

Before each frame the canvas's drawing buffer is matched to its size on screen in device pixels, capped at the largest texture the device allows.

## What a frame is drawn into

The renderer never touches the canvas. It is handed a frame target (`gpu/targets.ts`): a color view and a depth view of the same size. On the page those are the canvas's current texture and a depth texture that is re-created when the canvas changes size. In the render test they are two plain textures that are copied back and checked. One code path draws both, which is why the test can vouch for the page.

## The render pass

One pass, one pipeline, one draw call.

| Setting | Value | Why |
| --- | --- | --- |
| Color | Cleared to a dark blue-gray, then stored | The clear color is the sky for now |
| Depth | `depth32float`, cleared to 0, compare `greater`, written | Reversed depth. See [Coordinates](coordinates.md#clip-space-and-depth) |
| Triangles | Triangle list, counter-clockwise is the front, back faces culled | The underside of the ground is never seen |
| Vertex buffers | None | Each vertex works out its position from its index |
| Index buffer | 32-bit | A tile of 1,025 by 1,025 samples has more than 65,536 vertices |

## Uniforms

Data is grouped by how often it changes. That keeps per-frame work to one small buffer write, and it is the split that later milestones build on: what changes every frame in one group, what belongs to a tile in another.

**Group 0, the frame.** One 80-byte buffer, written every frame.

| Offset | Field | Type | Meaning |
| --- | --- | --- | --- |
| 0 | `view_projection` | `mat4x4f` | World space to clip space |
| 64 | `sun_direction` | `vec3f` | Unit vector from the ground toward the sun, in world space |

**Group 1, the tile.** One 24-byte buffer and one texture, written once when the tile is created.

| Offset | Field | Type | Meaning |
| --- | --- | --- | --- |
| 0 | `north_west` | `vec2f` | World position of the heightmap's north-west sample |
| 8 | `spacing` | `f32` | Meters between neighboring samples |
| 12 | `size` | `u32` | Samples along each side |
| 16 | `height_range` | `vec2f` | Lowest and highest height in the tile, for the height tint |

The texture is the heightmap itself: `r32float`, one height in meters per sample, read with `textureLoad` so no sampler or filtering is involved.

## The draw call

`drawIndexed` over the grid's index buffer: two triangles per cell, split along the south-west to north-east diagonal. Vertex `n` is heightmap sample `(n % size, n / size)`. The vertex shader (`shaders/terrain.wgsl`) turns that into a world position, reads the height and the neighbors' heights from the texture, and outputs the clip position, the height and the ground's gradient. The fragment shader turns the gradient into a normal and applies the lighting model described in the [overview](../overview.md#how-the-terrain-is-lit).

## When something goes wrong

WebGPU validation errors do not throw. The page listens for them and writes them to the console, and the render test fails on any of them. If the device is lost (a driver reset, or a phone reclaiming the GPU), the page shows the unsupported screen with the reason instead of a frozen picture. Recovering from a lost device is not built yet.
