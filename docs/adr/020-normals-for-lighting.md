# ADR 020: Where the normals for lighting come from

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M3

## Context

Light on a pixel needs the surface normal of the ground under it. Until now the fragment shader worked it out for every pixel from the heightmap: the slopes at the three samples around the pixel, for the level of detail drawn there and for the next coarser one, which is up to 30 texture reads a pixel ([ADR 011](011-level-of-detail-changes.md)). Nothing was stored.

[Issue 67](https://github.com/carsonbentley/facet/issues/67) asked for normals in a texture, at a finer spacing than the mesh, so that lighting keeps its detail on coarse tiles. It was written before ADR 011, and two things have changed since:

- **Lighting already follows distance and not the tile.** Since ADR 011 a spot is lit with the normals of the level its distance calls for, whichever tile draws it. A coarse tile and the fine tiles under it are lit the same at the moment they are swapped.
- **Lighting is already as fine as the heights allow.** A tile is drawn where its cells are between 1 and 2 pixels wide, and it is lit from every one of its samples there. Finer lighting needs finer heights. The only finer heights are the four tiles one level down.

What is left of the issue is the cost of a pixel, and the question of where finer normals would come from.

## Options considered

1. **Keep working normals out in the fragment shader.** No memory and nothing to keep in step. Thirty dependent reads of a 32-bit float texture for every pixel of a 2880 by 1800 screen is about 150 million reads a frame. That is the largest single cost in the frame and it is highest on a phone.
2. **The client works out a normal texture for each tile from the tile's own heights.** One picture of normals for each level the tile can be drawn at. A pixel is then lit with two filtered reads. It costs 0.76 MB a tile and 3 ms in the decode worker. The lighting is the same as in option 1, to within the rounding of a signed byte.
3. **The pipeline publishes normals at twice the tile's resolution.** This is what "finer than the mesh" needs. A 1025 by 1025 normal picture holds the same information as the four tiles one level down and compresses no better than they do, so every tile would cost about four times as much again to download, for lighting that is one level sharper. Drawing one level finer costs the same bytes and sharpens the shape of the ground as well.
4. **The client works out a coarse tile's normals from the four tiles under it.** The same bytes as option 3, fetched as tiles the view did not ask for.

## Decision

The client works out each tile's normals from the tile's own heights when the tile is loaded, and keeps them in a texture (option 2). The pipeline publishes no normals, and no tile is lit from finer data than its own heights.

- **In the decode worker.** `bakeNormals` in `client/src/terrain/normals.ts` runs after the decode and hands the page a finished texture. A heightmap that did not come through a worker has its normals worked out on the page.
- **One picture for each level.** The tile's own samples, every second one, every fourth, down to the two samples at opposite corners. A coarser level's normals are measured over its own spacing, exactly as the coarser tile measures them. They are not an average of the finer ones, so the graphics card's own chain of smaller copies cannot be used, and it would halve 513 samples to 256 where the level above has 257. The pictures sit side by side in one texture of 770 by 520 texels.
- **Two signed bytes a texel**, `rg8snorm`: the east and north parts of the unit normal. The up part is what is left of the unit length. This is a format every WebGPU device can filter. A step of one in 127 changes a pixel by about one of its 255 steps.
- **The fragment shader reads the level its distance calls for and the next**, each blended between the four samples around the pixel by the sampler, and mixes the two as ADR 011 says.
- **A sample with no data** gets the average normal of its neighbors that have data, so the ground beside a hole is not lit as if the hole were level.

If lighting ever has to be sharper, the limit on how wide a cell may be on screen (`MAX_CELL_PIXELS`) is the control for it.

## Consequences

- **A pixel costs two filtered reads instead of up to thirty.** In the tests' software renderer the client tests take 2 minutes 17 seconds, down from 2 minutes 54 seconds, with three tests more. The gain on a real GPU is not measured ([issue 76](https://github.com/carsonbentley/facet/issues/76)).
- **A tile costs 2.77 MB instead of 2.0 MB.** The laptop budget of 512 MB holds 184 tiles where it held 255, against 176 in the most demanding view. On the phone screen three of the four test flights now need more than the 256 MB phone budget for a single view, up to 352 MB. The view is still drawn whole, because a view comes before the budget. Keeping heights in 16 bits, as the tile files already have them, would take a megabyte off every tile and put both devices below where they were ([issue 81](https://github.com/carsonbentley/facet/issues/81)). That has since been done: a tile costs 1.77 MB, and every test flight fits its device's budget ([the memory budget](../architecture/renderer/streaming.md#the-memory-budget)).
- **Normals are blended between four samples and no longer across a triangle.** The diagonal the mesh is split along no longer shows in the lighting. The CPU copy of the shading in the render test follows, and matches half the compared pixels exactly and 95% to within one step, as before.
- **A coarse tile and its four fine tiles are lit the same**, to within the threshold written for a level change: at most 0.2% of a frame's pixels differ clearly and at most 0.5 steps on average. The render test draws both and measures 0.005% to 0.05%.
- **Slopes on a tile's edge are still one-sided.** The worker has one tile's heights and nothing beyond its edge. The thin line that leaves after a level change stays with [issue 80](https://github.com/carsonbentley/facet/issues/80).
- **The gradient is no longer in the shader.** The slope-angle layer at M4 was going to reuse it. It can take the slope from the same normal: the tangent of the slope angle is the length of the east and north parts over the up part.
- **Reversing it is small.** The shader's two reads can be replaced by the old arithmetic on the heightmap, which is in the history of `terrain.wgsl`, and the texture dropped.
- **Revisit if** a normal step shows as banding on smooth snow under a low sun. Two 16-bit parts would end it at twice the memory.
