# Frame

What happens between page load and one drawn frame. File names are under `client/src/`.

## Startup

1. **Get a device** (`gpu/device.ts`). The page asks the browser for a WebGPU adapter, then a device, then a canvas context, and configures the canvas with the browser's preferred color format. Support is decided by trying, never by reading the browser's name ([ADR 001](../../adr/001-webgpu-only.md)). Each step that can fail has its own reason (`no-webgpu`, `no-adapter`, `no-device`, `no-context`), and the unsupported screen says which one happened.
2. **Create the renderer** (`terrain/renderer.ts`). The shader is compiled and the pipeline is built. This happens once.
3. **Load the terrain's manifest** (`terrain/pyramid.ts`). It lists the tiles that exist. No heights are fetched yet. If the manifest cannot be loaded, stand-in hills are used and the caption says so.
4. **Place the camera and the light** (`terrain/view.ts`, `lighting/sun.ts`) and attach the controls. The light starts as the map light from the north-west; [a switch](sun.md#the-light-on-the-page) changes it for the real sun.

## When a frame is drawn

Almost nothing on screen moves by itself, so there is no loop that redraws 60 times a second. A frame is requested when the canvas changes size, the camera moves, the sun moves or a terrain tile arrives. The one exception is a tile that arrived late: it is [eased in](streaming.md#a-tile-that-arrives-late) over a quarter of a second, and for that long each frame asks for the next. Requests are collapsed: many changes before the next display refresh draw one frame. An idle page uses no GPU time, which matters on a laptop battery and on a phone.

Before each frame the canvas's drawing buffer is matched to its size on screen in device pixels, capped at the largest texture the device allows. Then the tiles for this view are chosen, and any that are missing start to download ([Streaming and level of detail](streaming.md)).

## What a frame is drawn into

The renderer never touches the canvas. It is handed a frame target (`gpu/targets.ts`): a color view and a depth view of the same size. On the page those are the canvas's current texture and a depth texture that is re-created when the canvas changes size. In the render test they are two plain textures that are copied back and checked. One code path draws both, which is why the test can vouch for the page.

## The render pass

One pass, one pipeline, one draw call per tile.

| Setting | Value | Why |
| --- | --- | --- |
| Color | Cleared to a dark blue-gray, then stored | The clear color is the sky for now |
| Depth | `depth32float`, cleared to 0, compare `greater`, written | Reversed depth. See [Coordinates](coordinates.md#clip-space-and-depth) |
| Triangles | Triangle list, counter-clockwise is the front, back faces culled | The underside of the ground is never seen |
| Vertex buffers | None | Each vertex works out its position from its index |
| Index buffer | 32-bit, one per tile size | A tile of 513 by 513 samples has more than 65,536 vertices. Every tile of the pyramid is that size, so they share one buffer |

## Uniforms

Data is grouped by how often it changes. That keeps per-frame work to one small buffer write, and it is the split that later milestones build on: what changes every frame in one group, what belongs to a tile in another.

**Group 0, the frame.** One 112-byte buffer, written every frame.

| Offset | Field | Type | Meaning |
| --- | --- | --- | --- |
| 0 | `view_projection` | `mat4x4f` | World space to clip space |
| 64 | `sun_direction` | `vec3f` | Unit vector from the ground toward the sun, in world space |
| 76 | `sun_light` | `f32` | How much of its light the sun gives: 1 by day, 0 under the horizon. It sits in the 4 bytes a `vec3f` leaves empty, so the buffer is no bigger |
| 80 | `eye` | `vec3f` | The camera position in world space |
| 92 | `inverse_full_detail_distance` | `f32` | One over the distance at which a 1 m cell is as wide as selection allows. 0 turns morphing off. See [changing level without a pop](streaming.md#changing-level-without-a-pop) |
| 96 | `shadow` | `vec4f` | For [cast shadows](shadows.md): where the sun's bearing falls among the horizon map's 23 directions, the sun's height in degrees, and 1 if shadows are cast, 0 if not |

**Group 0 also holds a sampler**, which blends the four normals around a pixel and clamps at the texture's edge.

**Group 0 also holds the layers' block**: 80 bytes for each [layer](layers.md), its strength and 16 numbers of its own, written every frame.

**Group 1, the tile.** One 144-byte buffer and three textures per tile, written when the tile is first drawn. Only `coarseness`, `beyond` and `horizon` are written again after that. A tile that stays off screen gives them up and gets them again when it is drawn again ([the memory budget](streaming.md#the-memory-budget)).

| Offset | Field | Type | Meaning |
| --- | --- | --- | --- |
| 0 | `north_west` | `vec2f` | World position of the heightmap's north-west sample |
| 8 | `spacing` | `f32` | Meters between neighboring samples |
| 12 | `size` | `u32` | Samples along each side |
| 16 | `height_range` | `vec2f` | The heights that get the lowest and highest ground color. The same for every tile of a pyramid |
| 24 | `skirt` | `f32` | Meters of skirt hung below the tile's edges where its own samples are drawn, 0 for none |
| 28 | `base` | `f32` | The height of a stored 0, in meters |
| 32 | `step` | `f32` | Meters per stored unit |
| 36 | `coarseness` | `f32` | The least number of levels coarser than its own samples the tile is drawn. 0 except while a tile that arrived late is [eased in](streaming.md#a-tile-that-arrives-late) |
| 40 | `floor` | `f32` | The height a vertex with no data stands at, and the foot of the [walls](streaming.md#walls-where-the-ground-ends) |
| 44 | `walls` | `u32` | Bits 0 to 3: the north, east, south and west edge has no tile beside it, so its skirt is [the wall the coarser tile draws there](streaming.md#the-wall-on-a-tiles-open-edge). Bit 4: ground that ends inside the tile ends in a wall. 0 leaves the ground open |
| 48 | `beyond` | `array<vec4f, 5>` | The ground past the tile's north-east and south-west corner, ten heights in meters each, for [a wall that ends at an inside corner of the built area](streaming.md#an-inside-corner-of-the-built-area). -100,000 where there is none |
| 128 | `horizon` | `vec4f` | The part of a horizon map that lies over the tile: how far east and south it begins, and how big it is, each as a share of the map. See [cast shadows](shadows.md#one-map-a-tile-or-a-part-of-one) |

The first texture is the heightmap itself: `r16uint`, the 16-bit number the tile's file holds for each sample ([ADR 010](../../adr/010-tile-addressing-and-encoding.md)), read with `textureLoad` so no sampler or filtering is involved. The shader turns one into meters as `base + stored × step`. A stored 65,535 means no data, which the shader reads as missing: the vertex stands on the floor.

The second is the tile's normals: `rg8snorm`, the east and north parts of the unit normal at each sample, for each level of detail the tile can be drawn at. A 513-sample tile's is 770 by 520 texels. It is read through the sampler. See [changing level without a pop](streaming.md#changing-level-without-a-pop) for how it is laid out and [ADR 020](../../adr/020-normals-for-lighting.md) for why it exists.

The third is the horizon map the tile reads its shade from: `rgba8unorm`, six layers, one byte for each of 23 directions. It belongs to the map store and not to the tile, since several tiles can read parts of one map, and it is a single level texel until shadows are cast ([cast shadows](shadows.md)). A layer's own picture comes after it, from binding 4 on.

## The draw call

For each tile, `drawIndexed` over the grid's index buffer: two triangles per cell, split along the south-west to north-east diagonal, then the skirt's triangles. Vertex `n` is heightmap sample `(n % size, n / size)`, and the vertices after the last sample are the skirt's: four rows of four runs of `size`, one run for each edge. Between two tiles the four rows are in one place under the edge. On an edge with no tile beside it they stand out from it as the wall. The vertex shader (`shaders/terrain.wgsl`) turns that into a world position, reads the height from the texture, and moves it toward the shape of the coarser levels by how far the vertex is from the camera. It outputs the clip position, the height, the place in the tile's grid, the distance in bands and how much ground there is, at the level drawn and at the next coarser one. The fragment shader drops triangles with no ground at any corner, gives triangles with ground at some corners the wall's color, and for the rest reads the normal for the level drawn at that pixel from the tile's normal texture and applies the lighting model described in the [overview](../overview.md#how-the-terrain-is-lit).

## When something goes wrong

WebGPU validation errors do not throw. The page listens for them and writes them to the console, and the render test fails on any of them. If the device is lost (a driver reset, or a phone reclaiming the GPU), the page shows the unsupported screen with the reason instead of a frozen picture. Recovering from a lost device is not built yet.
