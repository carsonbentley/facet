# ADR 023: Walls where the ground ends

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M3

## Context

The ground is a sheet with nothing under it. Where the built area ends, the sheet ends, and a camera low over the ground outside the area looks under it. What it sees there is whatever hangs below the sheet: the skirts between tiles, from the wrong side. Which skirts there are depends on which tiles are drawn, so the picture under the ground changed with every change of level. That was the patch of 144 pixels in [issue 91](https://github.com/carsonbentley/facet/issues/91): after an 8 m tile gave way to its four 4 m tiles, the skirt between two of the new tiles showed from below, through the open north edge of the area, where the old tile had drawn nothing.

The skirts followed their rule. The fault was that the camera could see under the ground at all. The underside of the ground itself is not drawn, so from there the terrain was also hollow: sky showed through where there should be mountain.

The same holds for every place the ground ends: the edge of the built area today, and holes in the lidar and the edge of the published range later.

## Options considered

1. **Leave it and write it down.** No change to the picture. The view from outside the area stays hollow, and the level-change threshold stays at twice what the other views need.
2. **Hide the skirts from below.** A skirt between two tiles that faces the camera cannot be told from one seen through a gap from above, which is what skirts are for. Nothing in the shader knows what is on the other side.
3. **A skirt at the edge of the data, as deep as the other skirts.** Four cells. A ray that passes under it still sees under the ground, so the patch moves and does not go away.
4. **A wall from the edge of the ground down to a floor.** Nothing under the ground can be seen from anywhere above the floor. The built area becomes a solid block on a base, the way printed and cut-away terrain models look. The wall has to be the same wall at every level, or it pops in its turn.

## Decision

Where the ground ends, a wall closes it down to a floor: one height for the whole pyramid, a tenth of its height range below its lowest ground. The wall is one plain color.

It is made from what the mesh already has, with no new vertices and no extra texture reads:

- **Inside a tile**, a sample with no data stands on the floor in place of being left out. The triangles between it and the ground are the wall: one cell wide at the foot, so nearly upright. It follows the morphing rule the ground follows. A corner with no data counts as standing on the floor at every level, so a tile and the finer tiles that replace it draw the same wall, and the wall changes into the next coarser level's over the far part of a band as the ground does. Triangles with no ground at any corner are still not drawn.
- **On a tile's edge with no tile beside it in the pyramid**, the skirt goes down to the floor.

The stream gives every tile the floor and its open edges. A tile made without them is drawn as before, with the ground left open, which the tests that compare a picture with a ray cast of the heightmaps use.

## Consequences

- The patch is gone. The second view of the level-change test went from 0.09% of its pixels changing clearly to 0.05%, the same as the other three, and the threshold is 0.06% in place of 0.1%. The outline of the ground against the sky moves by 0 to 8 pixels at a change, against 142 with the ground left open.
- The picture changes at the edge of the built area: a slate-colored base under the terrain where there was a short skirt and then sky. Carson has not seen it. Taking it out again is one option in `stream.ts` (`walls: false`).
- The edge of the ground no longer jumps when a tile starts to change into the next level. Ground that the coarser level leaves out used to vanish at that moment. It now sinks into the wall over the far part of the band.
- A sample with no data of its own, under ground the coarser level draws, is drawn as that ground once the tile is far enough to be in the coarser shape. It used to be a hole there, which the coarser tile did not have.
- A tile's uniform block is 48 bytes, from 40.
- **Not exact where a tile's edge is the edge of the data**, as first built. There the finer tile's wall was upright under its edge, and the wall of the coarser tile that takes its place slopes out by one of its cells. Seen along the wall, 0.14% of the pixels changed at one such change, between the 2 m and 1 m tiles on the north edge of the test area. With the ground left open it was 0.33%.
- **Since [issue 94](https://github.com/carsonbentley/facet/issues/94)** the skirt of such an edge is the coarser tile's wall: four rows of skirt vertices, placed as the tile's own mesh would place two rings of cells past the edge, with heights from the morphing rule. The same change measures 0.03%, and the wall's outline moves by 6 pixels where it moved by 408. The look is the same: a slate wall down to the same floor. It is written up in [streaming.md](../architecture/renderer/streaming.md#the-wall-on-a-tiles-open-edge). The "no new vertices" above no longer holds for the skirt.
- **Since [issue 95](https://github.com/carsonbentley/facet/issues/95)** a tile whose east or west edge ends at an inside corner of the built area is told ten heights of the tile across that corner, and draws the corner as the coarser tile does: a triangle of ground with the wall under it, where two walls used to leave a notch. Only two of the four kinds of inside corner needed it. It shows only when tiles arrive late and close by. The look is the same. A tile's uniform block is 128 bytes, from 48. Written up in [streaming.md](../architecture/renderer/streaming.md#an-inside-corner-of-the-built-area).
- **Since [issue 98](https://github.com/carsonbentley/facet/issues/98)** whether a pixel of a wall is drawn is decided from how much ground each vertex has in what it draws, mixed at the vertex, and no longer from the two levels' numbers mixed at the pixel. Where the level drawn changes along a wall, the old way threw away a line of pixels down the wall and left sky showing through it. The look is the same otherwise. Written up in [streaming.md](../architecture/renderer/streaming.md#where-the-level-changes-along-a-wall).
- The floor is a guess at what looks right. If a later layer wants the base for something (a scale, a label, a cross-section), the wall's color is the place to start.
