# Streaming and level of detail

How the client draws ground it has only part of: which tiles it fetches, which it draws, and how tiles of different detail meet. File names are under `client/src/terrain/`.

This is the first slice of M3. It streams the Alta test area, 21 square kilometers, from the files served with the page. What is still to come is listed at the end.

![The Alta test area drawn from eight tiles at two levels of detail](alta-streamed.png)

The Alta test area from the north-north-east, drawn from eight tiles: six at 4 m between samples in front and two at 8 m behind. A frame from the render test, 1280 by 720 pixels.

## The pyramid

The pipeline publishes terrain as a quadtree of tiles ([ADR 010](../../adr/010-tile-addressing-and-encoding.md), [how it is built](../pipelines/terrain-pyramid.md)). Every tile has 513 by 513 samples. A level 0 tile has samples 1 m apart and covers 512 m. Each level above doubles the spacing, so one tile at level `L` covers the same ground as four tiles at level `L - 1`. The test area has 124 tiles over nine levels.

`manifest.json` lists the tiles that exist. The client reads it once (`pyramid.ts`) and from then on knows every tile's address, its place in the world and its URL without asking the server anything. A manifest in a format the client does not know is refused, and the page falls back to the stand-in hills.

## One tile, from bytes to heights

`fht1.ts` decodes a tile in one pass, [in a worker](#off-the-pages-thread): join the low and high bytes of each value, undo the sign fold, and add back the running sums along the row and down the column. A stored 65,535 becomes NaN, "no data here". The test area's coarse tiles are mostly that, because a level 8 tile is 131 km wide and only 4.6 km of it was built.

**Compression depends on the host.** ADR 010 stores tiles with brotli and lets the storage host undo it with a `Content-Encoding` header, which page code cannot do. GitHub Pages cannot send that header for a stored file. The copy served with the page is therefore built with the gzip fallback the ADR names (`pyramid.py --compression gzip`, 16.8 MB against 14.9 MB), and the loader undoes gzip itself with the browser's `DecompressionStream`, which works in a worker too. It looks at the first bytes to tell which it was handed, so the same client reads both hosts.

## Choosing tiles

`select.ts` walks the quadtree from the coarsest tile down, once per frame. At each tile it asks one question: **how wide is one of this tile's grid cells on screen, at the tile's nearest point?**

```
cell pixels = spacing × (drawing height / (2 × tan(fovY / 2))) / distance
```

If that is at most `MAX_CELL_PIXELS` (2), the tile is detailed enough and is drawn. If not, its four children are considered in its place. Ground near the camera ends up drawn from fine tiles and distant ground from coarse ones, and the triangle count follows the screen, not the size of the range.

- **Distance** is from the camera to the nearest point of the tile's box: its footprint on the map, from its lowest to its highest ground. A loaded tile knows its own height range. A child that is not loaded yet borrows its parent's.
- **Off-screen tiles are skipped.** A tile whose box is wholly beyond one edge of the view, or behind the camera, is neither drawn nor fetched.
- **A tile the manifest does not list is never asked for.**

## Streaming

`stream.ts` asks for the tiles a view lacks, six at a time, and keeps what it has loaded inside a [memory budget](#the-memory-budget). The fetching and decoding happen [off the page's thread](#off-the-pages-thread).

**A tile is replaced by its children only when every child the view can see is loaded.** Until then the tile itself stays on screen. This one rule gives three things:

- **No holes.** The view is whole from the moment the first tile arrives, and sharpens in place. Opening the page fetches levels 8, 7, 6 and so on in turn. The coarsest tiles are 2 to 10 kB each, so there is a picture almost at once.
- **No ground drawn twice.** A tile and its children are never on screen together.
- **Failure is soft.** A tile that fails to load is not asked for again, and its parent stays in its place. The page shows slightly coarser ground there instead of an error.

Each frame replaces the list of tiles waiting to be fetched, so tiles the camera has already moved away from are dropped before they cost a download. **A tile already on its way is given up** the moment a view stops asking for it: its download is aborted and its place goes to a tile the new view wants. Giving a tile up is not a failure, so it is fetched again if the camera comes back. When a tile arrives the page draws one more frame. Nothing else redraws, as before.

The corner of the page says what is on screen: how many tiles, the range of sample spacings, how many tiles are still on their way, and how many tiles and megabytes are held against the budget.

## Off the page's thread

The page has one thread for input, for choosing tiles and for telling the GPU what to draw. Work done there for a tile that happens to arrive is taken out of a frame.

**Workers do the fetch, the gzip and the decode.** `decode-pool.ts` keeps two workers running `decode-worker.ts`. The page sends a worker a tile's URL. The worker downloads the file, undoes the compression, decodes FHT1 and sends back the heights. The buffer is moved, not copied, so handing over a megabyte costs the page nothing. A tile goes to whichever worker has the fewest under way. One worker would keep up with six downloads. The second is there so that a tile landing while another is being decoded does not wait.

- **Giving a tile up reaches the worker**, which aborts the download and sends no answer.
- **If a worker cannot start**, the page loads tiles itself, as it did before, and says so in the console. The tiles the failed worker had are loaded again on the page.

**What is left on the page is the upload**: one texture write of a megabyte, 0.6 ms. It used to be 3.2 ms, because the renderer first searched every tile for samples with no data. That search cost more than the decode did. The decoder now counts those samples as it goes, and the renderer only has to fill them in for the tiles that have any.

### The frame-time budget

At 60 frames a second a frame has 16.7 ms. This is how M3 splits it on the page's thread:

| Part of a frame | Budget | Worst measured |
| --- | ---: | ---: |
| Choosing tiles (`select.ts`, `stream.ts`) | 2 ms | 1.0 ms |
| Tiles that arrive: placing and uploading them | 6 ms | 5.1 ms |
| Everything else: draw calls, the browser, the GPU | 8.7 ms | not measured, see below |

The first tile of a visit is the one exception. It also builds the index buffer every tile shares, which takes 12 ms, once, before there is any ground on screen.

### A pan, before and after

`client/bench/pan.mjs` pans the camera corner to corner over the test area, 4.5 km in 300 frames at 400 m from the ground, on a 1920 by 1080 screen. That is 900 m a second, and it brings in 77 tiles. Each number is the middle one of seven runs, in the tests' headless Chrome on a 4-core Xeon at 2.3 GHz.

| On the page's thread | Before | Decode in workers | Workers and the cheaper upload |
| --- | ---: | ---: | ---: |
| Tile work over the whole pan | 461 ms | 322 ms | 74 ms |
| Tile work per tile | 6.0 ms | 4.2 ms | 1.0 ms |
| Worst frame's tile work | 23 ms | 21 ms | 5.1 ms |
| Frames with more than 4 ms of tile work | 53 | 30 | 1 |
| Late frames (over 25 ms) | 5 | 2 | 0 |
| Frame time, 95th percentile | 19.0 ms | 17.7 ms | 16.9 ms |
| Longest frame | 33 ms | 36 ms | 21 ms |

Moving the decode alone took 1.9 ms a tile off the page, and left frames as bad as before: up to six tiles land in one frame, and each still cost 4 ms to upload. Both changes together hold the budget.

**What these numbers are not.** No frame is drawn in this measurement. The test browser has a software GPU that would spend longer on the triangles than on everything above, so the third row of the budget is not checked. The local server answers at once, so no tile was given up on the way. On a real connection a fast pan gives up many. A real GPU, a phone and a real network are still to be measured ([issue 76](https://github.com/carsonbentley/facet/issues/76)). The full results are in `client/bench/results/`.

## The memory budget

Without a limit the page would keep every tile it ever drew. One flight along the crest of the whole range loads 2,934 tiles, which is 5.8 GB. `stream.ts` therefore counts what it holds and drops tiles to stay inside a written budget (`budget.ts`).

**What a tile costs.** Every tile is 513 by 513 samples, so every tile costs the same: 1.0 MB for the heights on the CPU, which the camera reads to stay on the ground, and 1.0 MB for the same heights in a texture on the GPU. That is 2.0 MB a tile. The index buffer all tiles share is 6.0 MB once, and is not counted. (A megabyte in this section is 1,048,576 bytes, as in the page's readout.)

**The budget.**

| Device | Budget | Tiles | Most tiles one view used |
| --- | --- | --- | --- |
| Laptop or desktop | 512 MB | 255 | 176, on a 2880 by 1800 screen |
| Phone | 256 MB | 127 | 127, on a 1179 by 2556 screen |

A browser does not tell a page how much memory it may use, so the page sorts the device into one of the two rows: a phone if the browser reports 4 GB of memory or less, or reports nothing and the main pointer is a finger.

The last column is measured, not estimated. The test flies the whole range's manifest through the real selection code at both screen sizes, four ways: low along the crest, skimming the ground, over the shoulder and looking down. The low views need the most, because they see fine tiles in front and every coarser level behind them out to the horizon. Looking down needs 69 tiles on the laptop screen.

**What is dropped.** Once a frame, if the total is over the budget, tiles are dropped until it is not: **the tile used longest ago goes first**. Of tiles last used in the same frame, the finest go first, because a view that comes back is whole again as soon as its coarse tiles are there.

**What is never dropped.** A tile the latest frame used. That is more than the tiles on screen:

- the tiles drawn,
- the coarser tiles above them, which selection walks through to reach them and which go back on screen the moment the camera pulls away,
- tiles that have arrived and wait for the rest of their four before they can replace their parent.

Selection asks the stream about exactly these tiles and no others, so each question is recorded as a use. Nothing else has to keep track.

**The view comes before the budget.** If one view needs more than the budget, its tiles are all kept and the total stays over until the camera moves on. Dropping a tile the view uses would only fetch it again in the next frame. On the laptop screen the worst view leaves 79 tiles of room. On the phone screen it leaves none, which the mobile profile in M10 has to fix by drawing fewer pixels ([issue 74](https://github.com/carsonbentley/facet/issues/74)).

**A dropped tile is an ordinary missing tile.** Its texture and uniform block are destroyed and its heights released. When the camera returns, selection asks for it again and its parent covers the ground until it arrives, exactly as on first load. The browser's own cache usually still has the file.

A third of the tiles a view uses are the coarser tiles above the drawn ones. They are needed for their height range and as cover, but each still holds a full texture that is not being drawn. Not uploading it until the tile is first drawn would cut what a view needs by about a sixth ([issue 73](https://github.com/carsonbentley/facet/issues/73)).

## Drawing many tiles

The renderer (`renderer.ts`) draws a list of tiles in one pass, with one pipeline. Every tile is the same grid, so all of them share one index buffer. A tile owns only its heightmap texture and a 32-byte uniform block. See [Frame](frame.md) for the layout.

**One color scale.** The height tint runs over the whole pyramid's height range, from the manifest, and not each tile's own. A height is the same color in every tile, so colors meet at the seams.

**Missing ground.** A sample with no data is uploaded as a height far below any real one. The vertex shader flags such a vertex, and the fragment shader discards every triangle that has one at a corner. Slopes beside missing ground are measured one-sided, as they are on a tile's edge.

**Seams between levels.** Two neighbors of the same level share their edge samples exactly. A coarser neighbor has only every second one, and where the fine edge bends between them, a sliver of sky shows through. Each tile therefore hangs a **skirt** from its four edges: a wall four cells deep, colored like the edge above it. From above it is hidden behind the neighbor, and where there is a sliver it fills it with ground color. The skirt's vertices need no data: they are numbered after the grid's own, and the shader places each one under its edge sample.

## Moving across the terrain

The camera orbits a target point, and panning slides that point over the ground (`camera/orbit.ts`, `camera/controls.ts`). Any part of the area can be brought under the camera, and selection then fetches 1 m tiles there.

- **Input.** A drag with the second mouse button or with Shift held, two fingers dragged together, or the arrow keys and W A S D. One finger or the main button still orbits. Wheel and pinch still zoom.
- **The ground follows the pointer.** A pixel of drag moves the target by the ground one pixel covers at the target's distance, so a pan feels the same from near and from far. Toward the horizon one pixel covers more ground, and that correction is capped so a low view cannot fling the camera away.
- **The target stays on the ground.** Before each frame the target is clamped to the built area and set to the ground height there, read from the finest tile loaded under it (`StreamedTerrain.heightAt`). As finer tiles arrive, the height is refined.
- **The camera stays out of the mountain.** If the ground under the camera itself is less than 10 m below it, because a ridge stands between it and its target, its angle is raised a degree at a time until it clears.

`client/test/camera.test.mjs` plays real pointer, wheel and key events into the app's controls and checks where the camera ends up, that the spot under the pointer follows a drag, that the target lands on the ground a second decoder reads, and that a corner of the area can be brought to 1 m.

## How it is tested

`client/test/pyramid.test.mjs` and `client/test/worker.test.mjs`, in headless Chrome through the app's own workers, selection and renderer, with real fetches of the tiles:

- A manifest in another format is refused, and a tile that is not there fails with its HTTP status instead of drawing as empty ground.
- The app's decoder and a second one in the test give the same bits for a tile of every level, and neighbors agree along their shared edge. No two neighboring 1 m samples differ by more than a cliff can.
- The opening camera has the whole built area in frame, and the ground fills at least a quarter of it.
- Each drawn tile is fine enough for its distance, none is finer than needed, no two overlap, and zooming in brings finer levels down to 1 m.
- While tiles arrive, every intermediate picture matches a CPU ray cast of the tiles on screen. With every tile finer than level 2 failing, the view settles on level 2 and stays whole.
- Frames of mixed levels match the ray cast in depth and the shading model in color, and missing ground is sky.
- A tile's counted cost is its heights twice over, and the count equals the tiles the renderer has made and not freed.
- With a budget that three spots of the test area fill exactly, a fourth spot pushes out as many tiles as it brings: only tiles of the spot visited longest ago, finest first. The two spots visited since are drawn again with nothing fetched. Back at the first spot the dropped tiles are fetched again and the picture is the first one, byte for byte.
- A view that needs more than its budget is still drawn whole and right, and the tiles it leaves behind are dropped in the next frame.
- Flights over the whole range, 110 km in 500 m steps at the laptop and the phone screen size, stay inside each device's budget at every step, both resting at each step and moving on after one round of fetches. The whole range's 30,308 tiles are not in the repository, so these flights use its real manifest and made-up ground, with no GPU: selection and the stream cannot tell the difference. Flying back over the same ground fetches tiles again, and flying one way never does.
- A worker decodes a tile of every level to the bits the test's own decoder reads from the file, and the page fetches nothing while it does. With a worker script that does not exist, the same tiles come out of the page's own loader.
- A tile given up gets no answer from its worker, which goes on to the next. A tile already given up is never sent.
- A camera that moves on while 1 m tiles are on their way gives up exactly those. Their places go to the new view in the same frame, none is counted as failed, and back at the first view they are fetched a second time and drawn. This runs with no network, so that the tiles can be held back.
- No pixel of sky has ground above and below it. The same views do show such slivers when the skirts are turned off, which the test also checks, so the check is known to see them.

`client/test/render.test.mjs` draws one 1 m tile of the same pyramid on its own, for the checks that need a single piece of ground: depth against the ray cast from close up, color against the shading model under two suns, and the slope on a tile's edge.

Each check was made to fail once by breaking the line it guards.

## Not built yet

These remain in M3:

- **Textures only for tiles that are drawn.** The coarse tiles above the drawn ones hold a texture they do not need ([issue 73](https://github.com/carsonbentley/facet/issues/73)).
- **Smooth changes of level.** A tile is swapped for its children in one frame, which can be seen as a pop.
- **Normals that do not thin with the mesh.** Shading detail still follows the triangles. See the note at the end of [how the terrain is lit](../overview.md#how-the-terrain-is-lit).
- **Whole frames on a real GPU.** The frame-time budget is checked for the page's thread only ([issue 76](https://github.com/carsonbentley/facet/issues/76)).
- **The storage host.** Tiles for the whole range will come from Cloudflare R2 ([ADR 018](../../adr/018-storage-and-compute-host.md)), with brotli.
