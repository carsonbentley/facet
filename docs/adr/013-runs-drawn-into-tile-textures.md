# ADR 013: Runs and lifts are drawn into a texture for each tile, by the client

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M5

## Context

Runs and lifts are lines on a map: 2,262 of them in the box, 34,513 segments, in the terrain's own grid ([the resort pipeline](../architecture/pipelines/resort-runs.md)). On the page they have to lie on the ground at every level of detail. The ground under a far run is drawn from samples 64 m apart and morphs as the camera moves ([ADR 011](011-level-of-detail-changes.md)), so a line with heights of its own would float over it or sink into it.

The layer contract ([ADR 012](012-layer-plug-in-contract.md)) already has the place for this: a layer may have a texture for each tile, read at the pixel's place on the tile, and its shader function returns a color to lay over the ground. A color laid on the ground cannot float. What is open is where the textures come from.

Three more facts:

- **Picking needs the lines anyway.** Clicking a run ([issue 126](https://github.com/carsonbentley/facet/issues/126)) has to find which run is under a point on the ground, and showing it selected has to redraw it. The page will hold the lines whatever draws them.
- **Few tiles have runs.** Of the pyramid's 30,308 tiles, 1,117 are crossed by a run or lift: 697 of the 22,654 at 1 m, and fewer at every level above.
- **Everything published spends from a free allowance** with hard caps ([the free-tier budget](../architecture/pipelines/free-tier-budget.md)), and a tile fetched is a request against the Worker's daily limit.

Drawing a tile's texture in the browser was measured with `client/bench/run-textures.mjs`, with the browser's 2D canvas off screen, in the tests' headless Chrome:

| Level | Tiles with runs | One 512 px texture, typical | Worst tile | All tiles of the level |
| --- | ---: | ---: | ---: | ---: |
| 1 m | 697 | 0.5 ms | 3.4 ms | 0.39 s |
| 4 m | 91 | 0.9 ms | 5.1 ms | 0.12 s |
| 16 m | 23 | 1.6 ms | 14 ms | 0.06 s |
| 64 m | 6 | 8.6 ms | 17 ms | 0.04 s |
| 256 m | 1 | 36 ms | 36 ms | 0.04 s |

At 1,024 px a typical 1 m tile takes 1.3 ms. The full table is in `client/bench/results/run-textures.json`.

## Options considered

1. **Textures drawn by the pipeline and published as files.** What the overview first planned. The client only fetches and shows. About 1,100 more files to publish and to fetch, one more request for each tile with runs, a new format to version, and a republish whenever a line's width or color changes. The page still needs the lines for picking.
2. **Textures drawn by the client from the file of lines.** The page fetches one file of about 1 MB (far less compressed) and draws a tile's texture when the tile is first shown. A millisecond a tile. Nothing more is published, style is code, and a selected run is the same drawing with one line in another color.
3. **Lines drawn as geometry.** Ribbons of triangles with heights sampled from the terrain. Sharp at any zoom. The heights have to follow the morphing ground exactly, across tiles of different levels, or the ribbon cuts through ridges and hangs over gullies. It is a second renderer beside the layers, and the contract was written so there would be one.
4. **Lines worked out in the fragment shader.** Each tile gets a list of its segments in a buffer and every pixel measures its distance to them. Sharp at any zoom and no textures. A coarse tile has thousands of segments, which every one of its pixels would walk, so it needs a grid or tree over them as well.

## Decision

Runs and lifts are a layer whose texture for each tile is drawn by the client from the resort pipeline's one file of lines. Tiles that no run or lift crosses get no texture and the layer is skipped for them.

- **512 px a tile** to start with, which at 1 m is half the ground's own detail and at every coarser level is the ground's detail or better.
- **Lines are drawn a few pixels wide in the texture,** so they keep about the same width on screen as the level changes with distance.
- **The pipeline publishes lines, not pictures.**

## Consequences

- **This builds the part of the layer contract left unbuilt:** a layer with a texture of its own for each tile, made and thrown away with the tile. Snow and wind (M6) will use the same part with textures that are fetched.
- **Memory.** A 512 px texture of four bytes a pixel is 1 MB, against a tile's 2.8 MB. Only tiles with runs have one, and it counts against the tile budget like the rest of the tile. A single byte a pixel, with the color looked up in the shader, would quarter that and is the first thing to try if the budget is tight.
- **Close up, a run is soft.** At the closest zoom a texel is a meter of ground, and a line's edge is blurred over a meter. That is in keeping with what a run is. If it looks poor, 1,024 px costs 1.3 ms and 4 MB a tile, for the finest level only.
- **The first view pays for its tiles' textures** on the page's thread: a millisecond for a typical tile, and once 36 ms for the coarsest. A worker would take that off the page's thread, at the price of textures that arrive a frame late. It is the first thing to build if a frame is seen to drop.
- **Nothing is published for it and nothing is fetched for each tile.** One file, cached by the browser.
- **The overview's "run overlay tiles" are no longer an output of the resort pipeline.**
- **Reversal:** option 1 is the same layer with its textures fetched, not drawn. Revisit if a phone cannot afford the drawing or the memory, or if runs need to be sharper than a texture allows, which points to option 4 for the finest level.
