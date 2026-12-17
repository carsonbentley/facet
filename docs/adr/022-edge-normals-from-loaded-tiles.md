# ADR 022: Where the sample beyond a tile's edge comes from

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M3

## Context

The slope at a sample is the height difference between its neighbors on either side. A tile has no samples beyond its own edge, so on the edge the slope was measured over one step, from the inside ([ADR 020](020-normals-for-lighting.md)). The tile on the other side measured the same spot from its side. The two normals differed a little, and on rough ground that showed as a faint line along every tile edge. After a change of level it was the most regular thing left on screen: the parent measured the slope along its middle from both sides, and its four children met there with one-sided slopes ([issue 80](https://github.com/carsonbentley/facet/issues/80)).

[ADR 010](010-tile-addressing-and-encoding.md) saw this coming and left it open: "the layer code at M4 decides whether to fetch the neighbor or accept a one-sided difference". Lighting reached it first.

The sample that is missing is one step beyond the edge, and a tile's normals exist at ten levels, each with a step twice the one before. So what is needed is, for each of the four edges, the row of samples 1, 2, 4, up to 512 samples out, at the matching spacing along the edge. That is about 4,100 heights for a tile.

## Options considered

1. **Put them in the tile's file.** The pipeline has the whole mosaic and can write a margin with each tile: about 4,100 more heights, 1.6% more samples. The worker then works out correct normals in one go, and the page does nothing. It changes the tile format of ADR 010, which was fixed "before the pipeline writes its first pyramid" because changing it means rebuilding and republishing every tile and changing both decoders. The margin's heights can also lie outside the tile's own lowest and highest, which the 16-bit packing and the tile's bounding box are both built on.
2. **Take them from tiles the page already holds.** The neighbor of the tile's own level has every one of them. Where that neighbor is not loaded, a coarser tile that covers the ground has the ones the coarser levels need. The page works the edge normals out again when such a tile is there, and writes them over the edges of the normal texture. No format change and no new bytes to download or keep. It costs the page's thread about 0.4 ms for every tile that arrives, and the edges of a tile are right a little after the tile is, not with it.
3. **Fetch the neighbor for its edge.** Every tile on the rim of what is drawn would pull in up to four tiles nobody looks at, 1.8 MB each in memory, for one row of samples.
4. **Hide it in the shader.** Fade lighting toward a coarser level near a tile's edge, where both sides agree. The line would become a band of blurred lighting along every edge. It moves the error and does not remove it.

## Decision

The sample beyond a tile's edge is taken from a tile the page already holds (option 2), and the tile format does not change.

- **`edges.ts`** works out the normals along a tile's four edges again, at every level the tiles beside it have the samples for, by the same rule as inside a tile. It keeps for each edge the finest level done so far, so nothing is done twice.
- **The stream finds the tile beside each edge**: the neighbor of the tile's own level, or else the finest loaded tile above that neighbor, which can be the tile's own parent. A coarser tile mends the coarser levels, which are the ones drawn beside a coarser tile. The neighbor mends the rest if it arrives.
- **The renderer writes the result over the edge rows and columns of the tile's normal texture.** Ten small writes an edge. The tile keeps no copy.
- **It is done a little each frame.** A frame measures edges only while it has spent less than 1 ms on its tiles, uploads included. The rest waits for the next frame, with the tiles on screen first, and the page keeps drawing until none is left.
- **Normals that are freed and worked out again start one-sided again** and are mended again in the frame the tile is next drawn.

## Consequences

- **The line is gone.** On the pixels along the edges of the four new tiles, the frame after a level change differed from the frame before by 4 to 7 of a channel's 255 steps on average. It is now 0.4 to 0.5, less than one step. The written threshold for a level change went from 0.2% of the pixels to 0.1%.
- **Late tiles are lit right from far up.** The view that needed twice the threshold in [ADR 021](021-easing-in-late-tiles.md) (0.28% of its pixels) now measures 0.04%, and its exception is removed.
- **The page's thread does more for each tile**: 1.3 ms where it was 0.9 ms, in the bench's pan. The worst frame is unchanged at 4.9 ms of 6, because edges give way to uploads.
- **A tile's edges are right a few frames after the tile.** In those frames it has the faint line it always had. Tiles that wait for the rest of their four are usually done before they are drawn.
- **The picture at rest does not depend on how it was reached.** The tests compare a view mended one tile a frame, a view whose tiles arrived a level at a time and a view that had lost and remade its normals with the same view loaded at once, bit for bit. This holds because the levels drawn at an edge are always among those the tile across it can mend. If selection ever draws a tile closer than its level allows beside a much coarser one, that edge would show its one-sided finer levels again.
- **Lighting depends on which tiles are loaded**, which it did not before. A slope layer at M4 that reads the same normals inherits both the fix and this dependence.
- **The outer edge of the built area is still one-sided.** There is nothing beyond it.
- **Reversing it is small.** `mendEdges: false` on the stream turns it off, and the tests keep drawing that way to show the line. Removing `edges.ts` and one call in `stream.ts` removes it.
- **Revisit when the tiles are republished for the storage host** ([issue 48](https://github.com/carsonbentley/facet/issues/48)). If the format is opened then for any other reason, a margin in the file (option 1) would take this work off the page's thread and make a tile right the moment it arrives. Also revisit if a real GPU or a phone shows the extra 0.4 ms a tile in its frame times ([issue 76](https://github.com/carsonbentley/facet/issues/76)).
