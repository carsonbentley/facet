# ADR 021: Easing in tiles that arrive late

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M3

## Context

[ADR 011](011-level-of-detail-changes.md) made a change of level invisible by drawing far ground in the shape of coarser levels, by distance alone. It left one case: finer tiles that arrive after the camera is already closer than the distance over which they would have changed shape. They show their own samples at once, and the ground sharpens in one frame. ADR 011 expected this to be rare at an ordinary pace and said it had not been measured.

It has now been measured ([a tile that arrives late](../architecture/renderer/streaming.md#a-tile-that-arrives-late)). With every tile 80 to 500 ms on its way:

- An ordinary zoom on a good connection is on time. At 500 ms a tile, more than half its tiles are late, and a fast zoom is late on any connection.
- Opening the page is always late: 8 of the 14 tiles that replace a coarser one, whatever the delay.
- A pan is late for 19 tiles in 20, at any speed and delay, because a tile is asked for only once it is on screen.

So late tiles are the common case, not the rare one.

ADR 011 turned down morphing over time for three reasons: it needs a clock, so the page has to draw after the camera stops, the picture depends on how the camera got there, and a test cannot ask what a view should look like. Those reasons still hold for morphing over time as the whole method. The question here is what to do in the one case distance cannot cover.

## Options considered

1. **Leave it.** Nothing to build. Every page load and every pan pops.
2. **Fetch a tile's children before selection needs them.** Ask for them from farther away, or from a little outside the view, so they are loaded when the swap is due. It keeps the page still and the picture a matter of the view alone. It cannot help the page opening or a zoom faster than the network, which are late by their nature. It costs memory and downloads for tiles that may never be drawn. For a pan it is the right cure, because there the lateness comes from asking too late and not from the network.
3. **Ease a late tile in over time.** A tile that goes on screen starts in the shape of the tile it replaces and comes down to its own over a few frames. It covers every late tile whatever made it late. It needs a clock for as long as the ease lasts.
4. **Cross-fade the old tile and the new.** Turned down in ADR 011 for drawing the ground twice and showing two ridgelines at once.

## Decision

A late tile is eased in over time (option 3), as a floor under the rule of ADR 011 and not in place of it.

- **Each tile on screen has a coarseness**: the least number of levels coarser than its own samples it is drawn. Where distance calls for more, distance decides. The shaders apply it where they turn a distance into a level, so heights, normals, skirts and missing ground follow together.
- **A tile new on screen starts where the frame before left the ground**: as many levels up as the tile it replaced was above it, plus what that tile still had left.
- **It comes down to 0 in 250 ms a level**, and faster from higher up, so a string of late levels is one sharpening of under a second.
- **At 0 the rule of ADR 011 is all there is.** Every tile gets there a moment after the last one arrives.

Fetching ahead (option 2) is not turned down. It is the cure for the pan, and is [issue 86](https://github.com/carsonbentley/facet/issues/86). The two fit together: fetching ahead makes fewer tiles late, and easing covers the ones that still are.

## Consequences

- **A late tile no longer jumps.** In the frame late tiles arrive, 0.02% to 0.28% of the pixels change clearly, against 1.4% to 6.7% drawn at once.
- **The page draws by itself for a quarter of a second after a tile goes on screen.** This gives up "nothing on the page moves by itself" for that long, and no longer. An idle page still uses no GPU time.
- **The same camera at rest still draws the same picture**, which is what ADR 011's tests rest on. A test asks what a view should look like after the ease, and the answer is bit for bit what it was. During an ease the picture does depend on how the camera got there, and the tests drive the clock themselves to check it.
- **It costs no memory.** The number took the 4 bytes of padding in a tile's uniform block.
- **Lighting is not exact from far up.** A tile held several levels above its own is lit from a small picture of normals in which the one-sided edges count for much. Two levels up, from steeply above, 0.28% of the pixels change, more than the 0.2% allowed for an ordinary change. Seven levels up, which only happens while the page opens, it is several percent. Two-sided slopes on tile edges ([issue 80](https://github.com/carsonbentley/facet/issues/80)) should bring both down.
- **A tile going coarse is not eased.** A coarser tile has no finer shape to start in. Where that shows, in a pan, the cure is to not put the coarser tile back at all (issue 86).
- **Reversing it is small.** A stream made with an ease of 0 ms draws as before, which is how most of the tests run.
- **Revisit** the 250 ms once the page has been seen on a real screen ([issue 76](https://github.com/carsonbentley/facet/issues/76)). It was chosen without one.
