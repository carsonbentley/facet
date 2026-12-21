# ADR 012: The layer plug-in contract

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M4

## Context

The terrain is drawn by one pipeline. Its fragment shader in `client/src/shaders/terrain.wgsl` tints the ground by height, lights it from the tile's normal texture ([ADR 020](020-normals-for-lighting.md)), draws contour lines and colors the walls. Height and normal follow the level a pixel's distance calls for ([ADR 011](011-level-of-detail-changes.md)), so nothing pops.

From M4 on the map has to show more than the ground. The [roadmap](../roadmap.md) asks for slope, aspect and elevation in M4, runs in M5, snow and wind in M6, sun and shadow in M7 and scores in M8. They are of two kinds:

- **Worked out from the ground.** Slope, aspect and elevation need nothing the shader does not already hold.
- **Read from files of their own.** Snow, wind, runs and scores come from pipelines, per tile or per area, and some of them change by the hour.

If nothing is decided, each of these is added by hand to the one shader and the one renderer. By M8 that is a fragment shader with eight features woven through each other, a renderer that knows every file format, and no way to test one layer without the rest.

What the decision has to respect:

- **The vertex shader is the expensive part.** It reads seven texels a vertex to morph between levels, and a tile is over half a million triangles.
- **A phone has 256 MB** for tiles ([the memory budget](../architecture/renderer/streaming.md#the-memory-budget)). Whatever a layer keeps on the GPU counts against it.
- **Tests compare a drawn frame with a CPU copy of the shading** (`client/test/shade.mjs`). A layer has to be testable the same way.
- **With no layer on, the picture must be the one drawn today.**

## Options considered

1. **No contract.** Each layer is written into `terrain.wgsl` and `renderer.ts` and switched by a flag. Nothing to design, and fine for three layers. It is the tangle described above by the eighth.
2. **A pass per layer.** The terrain is drawn again for each layer that is on, with that layer's own shader, blended over the frame. Layers cannot touch each other. Every layer pays the vertex shader again, so three layers cost four times the geometry, and a layer drawn over finished pixels cannot be lit with the ground.
3. **One pipeline put together from the layers.** Each layer hands over a piece of shader with a fixed signature. The renderer joins the pieces to the terrain shader once, when the page starts, and calls each in order for every pixel. The geometry is drawn once however many layers there are. A layer that is off costs one test of a number.
4. **Draw the ground's facts to textures, then color the screen.** A first pass writes height, normal and position for each pixel. Each layer is then a pass over the screen. Layers know nothing of tiles at all. It needs two or three more screen-sized textures, which is tens of megabytes on a phone, and a layer with files still has to find the right tile's texture for each pixel, which is the hard part it was meant to remove.

## Decision

One pipeline is put together from the layers (option 3). A layer is one TypeScript module that declares four things, and the renderer knows nothing else about it.

- **What it is called.** An id, a title, and a legend: the colors it draws and what each means. The switches and the legend on the page are made from this, so a layer cannot be on the map without saying what its colors mean.
- **Its piece of shader.** One WGSL function, `fn layer_<id>(surface: Surface, values: LayerValues) -> vec4f`, that returns a color and how much of it to lay over what is beneath. `Surface` is what the terrain shader already knows at a pixel: place, height, the unit normal, and where the pixel lies in its tile. The level-of-detail rule has been applied before the layer sees them, so a layer cannot pop. Names inside a piece start with `layer_<id>_`.
- **Its numbers.** Up to four `vec4f` of settings (band edges, a threshold, a time), which the layer fills in each frame. They live in one uniform array for all layers with each layer's opacity. Switching a layer on or off is a change of its opacity. The shader is never rebuilt after the page starts.
- **Its files, if it has any.** A function from a tile's address to a URL, the texel format, and a decoder. The stream fetches, decodes, uploads and throws away a layer's texture with the tile it belongs to, through the same queue, the same workers and the same memory budget as heights. The texture arrives in the layer's function as one more argument. Until it has loaded, the layer draws nothing on that tile.

Layers are laid over the ground in the order they are registered. Each says whether it goes on **before lighting**, as a tint of the ground that the sun then shades (slope, aspect, elevation, snow depth), or **after lighting**, as ink that stays the same in shadow (runs, lines, marks).

A layer also ships a CPU copy of its function for the tests, beside the shader, and the render test checks one against the other.

What is not a layer: anything that is not a color on the ground. Labels, markers, lift lines in the air and the sky are passes of their own. The sun's direction and shadows change the lighting itself and stay in the terrain shader ([ADR 015](README.md)).

## Consequences

- **Adding a layer is adding a file and one line that registers it.** The terrain shader and the renderer do not change. That is the test of the contract in M4: the second and third layers must go in without touching either.
- **A layer can be read, tested and removed alone.** Its shader, numbers, files and legend are in one place.
- **Geometry is drawn once.** Every layer that is on adds its own cost per pixel and nothing per vertex. A layer that is off costs one comparison.
- **The shader is text joined at startup.** WGSL has no way to include a file, so the pieces are joined as strings and a mistake in one layer fails the whole pipeline. The renderer reads the compiler's messages and names the layer. A test builds the pipeline with every layer.
- **The set of layers is fixed while the page runs.** A layer cannot be loaded later without building the pipeline again. Nothing planned needs that.
- **A layer with files costs memory for every tile on screen**, and the budget counts it. How many such layers a phone can hold at once is not known until M6 has one, and may mean a layer's texture is coarser than the heights. The contract allows that: a layer names its own texel size.
- **Layers cannot see each other.** A score made of snow, wind and sun is a file from the pipeline, not a layer reading three others. That keeps the model in one place, the pipeline, where it can be versioned ([ADR 016](README.md)).
- **How a layer's files change with time is not decided here.** A layer's function from address to URL takes the snapshot too, and [ADR 014](README.md) says what a snapshot is.
- **Reversing it is cheap early and dearer later.** With three layers, going back to a flag each (option 1) is an afternoon. A layer that needs its own geometry does not fit and would be a pass of its own (option 2) beside the others. Runs were the likely case, and the leaning of [ADR 013](README.md) is to draw them into per-tile textures, which fits.
- **A second kind of data was added on 2026-12-21.** Beside a picture for each tile, a layer may have one grid for the whole box at one moment, which is what snow is ([ADR 028](028-conditions-snapshot-format.md)). It went in as one more field of the contract and one helper in the terrain shader, and the snow depth layer is one file and one line like the others.
- **Revisit** if a real phone shows the fragment shader too slow with several layers on, or if a layer needs to read another's result.
