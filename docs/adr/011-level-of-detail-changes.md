# ADR 011: Changing level of detail without a pop

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M3

## Context

The client draws the ground from a quadtree of tiles ([ADR 010](010-tile-addressing-and-encoding.md)). Every frame it picks, for each part of the view, the coarsest tile whose grid cells are at most 2 pixels wide on screen ([Streaming and level of detail](../architecture/renderer/streaming.md)). As the camera comes closer, a tile is replaced by its four children in one frame.

A coarse tile keeps every second sample of the tiles under it. The children put the in-between samples back. On steep or rough ground those samples sit meters off the straight line between their neighbors, so the swap shows: the ground jumps and the lighting sharpens in one frame. Measured on the test area, between 1.6% and 5.7% of a frame's pixels change clearly in that frame. The roadmap's exit criterion for M3 is "no cracks or visible popping".

Three things shape the choice:

- **Tiles are large against the distances they are chosen by.** A tile is 512 cells wide. On a 512-pixel-high frame a tile is fine enough from 309 of its own cells away, and its parent from 618. One tile therefore reaches across ground that, by distance, belongs to two or three levels.
- **Nothing on the page moves by itself.** A frame is drawn only when the camera, the sun or the size changes, or a tile arrives. An idle page uses no GPU time.
- **A tile is one megabyte of heights and nothing else.** There are no stored normals and no per-vertex data. Memory is held to a written budget.

This record replaces the "Proposed" line the index carried for 011, "CDLOD with geomorphing".

## Options considered

1. **Fade between the two.** Draw the parent and the children together for a while and cross-fade. It needs no change to the geometry. It draws the swapped ground twice, needs either blending or a dither pattern on opaque ground, and where the two shapes differ by meters the fade shows two ridgelines at once. It also needs a clock, so the page would have to keep drawing after the camera stops.
2. **Morph over time.** After a swap, slide the new samples from the old shape to their own over half a second. Simple to state, and it hides the swap at any distance. It needs the same clock, the picture depends on how the camera got there, and a test cannot ask "what should this view look like".
3. **CDLOD as published.** Morph each vertex by its distance from the camera, finishing the morph before the node is swapped, and select nodes by distance ranges, drawing a node in quarters where only part of it is in range. It is proven and cheap. It assumes that all of a drawn node lies inside its level's range, which is what drawing in quarters is for. With 512-cell tiles chosen by their nearest point, most tiles do not, and changing selection to make them fit means many more, smaller draws.
4. **Morph by distance alone, over as many levels as a tile spans.** Define the ground to draw at a point by the point's distance from the camera and nothing else: a tile's own samples up close, and farther away the shape of each coarser level in turn, changing from one to the next over the far part of each level's range. Any tile fine enough for a spot can work that shape out from its own samples, because a coarser level's samples are a subset of its own. Selection stays as it is.

## Decision

The ground is morphed by distance alone (option 4), in the shaders, from the tile's own heightmap. No tile is rebuilt on the CPU and nothing is stored per tile.

- **Distance is counted in bands.** For a tile with samples `spacing` apart, a point is at band 1 where that tile's cells are exactly as wide as selection allows, at band 2 where its parent's are, at band 4 for the level after that. Selection and the shader are given the same distance, so they agree on where each level ends.
- **Within a band, the first half is one level and the second half changes into the next.** From 1 to 1.5 the ground is the level's own shape. From 1.5 to 2 it moves in a straight line to the shape of the next coarser level, and arrives exactly where the next band begins.
- **The vertex shader moves the heights.** The coarser shape at a vertex is the flat triangle the coarser tile would draw over it, so a fully morphed tile lies exactly on its parent.
- **The fragment shader works out the slope**, by the same rule, for every pixel. Slopes were per vertex before. A coarser level's slopes come from samples most of a fine tile's vertices do not stand on, and a frame has far fewer pixels than vertices.
- **Missing ground and skirts follow the same rule.** A triangle the coarser level would leave out is left out, and a skirt is as deep as the level drawn at that spot needs.

At the moment a tile is swapped, every point of it is at band 1 or beyond for the parent, which is band 2 or beyond for the children. Both draw the same ground there. The same holds along an edge between neighbors of different levels.

## Consequences

- **The pop is gone to within a written threshold.** Across a level change at most 0.2% of a frame's pixels may differ clearly, and the render test measures 0.05% to 0.09% on four changes. What is left is a thin line along the new tiles' edges, described below.
- **Neighbors of different levels now draw the same edge**, to within a hundredth of a cell. Skirts stay all the same: a fine tile still has vertices in the middle of its coarse neighbor's straight edge, and rounding there can leave a pixel of sky. They also cover a tile that is still on screen closer than its level allows, while its children load.
- **Far ground is a little coarser than before.** A tile used to show its own samples all the way to its far side, which could be two or three levels finer than the view needed. Now each spot shows the level its distance calls for. No spot is drawn coarser than selection's 2-pixel limit.
- **The vertex shader reads 7 texels instead of 9, and the fragment shader reads up to 30 where it read none.** In the test's software renderer a frame takes about a third longer, and the client tests take 2 minutes 54 seconds with the new checks. On a real GPU the balance is not known and belongs to the frame-time measurement ([issue 76](https://github.com/carsonbentley/facet/issues/76)).
- **A tile that arrives late still sharpens in one frame.** If the camera is already closer than the first half of a band when the children arrive, they are drawn with their own samples at once. Morphing hides a swap that happens at the distance selection asks for it. It does not hide the network. When the camera moves at an ordinary pace the children should arrive while the spot is still in the morphing half, which is a quarter of the distance wide. That has not been measured on a real connection.
- **Slopes on a tile's edge are still measured one-sided.** A tile has no samples beyond its edge, so the slope along the edge of a new, finer tile differs a little from what its parent showed there. That is the line left after a level change. Shading from a normal texture ([issue 67](https://github.com/carsonbentley/facet/issues/67)) is where it can be fixed.
- **The view decides the picture.** The same camera always draws the same ground, however it got there, which is what lets the test compare a frame with a CPU copy of the rule.
- **Reversing it is small.** The renderer morphs only when it is handed the camera position and the distance. Left out, every tile is drawn from its own samples, which the tests still do for single tiles.
- **Revisit if** the frame-time measurement shows the fragment shader's reads cost too much on a phone. The slopes could then come from the normal texture of issue 67, which needs one read per level instead of fifteen.
