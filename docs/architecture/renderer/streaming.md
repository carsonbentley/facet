# Streaming and level of detail

How the client draws ground it has only part of: which tiles it fetches, which it draws, and how tiles of different detail meet. File names are under `client/src/terrain/`.

The page streams the whole range, Powder Mountain to Sundance, from the storage bucket ([where the tiles come from](#where-the-tiles-come-from)). Most of this page was worked out and is tested on the Alta test area, 21 square kilometers, which is still served with the page as a fallback. What is still to come is listed at the end.

![The Alta test area drawn from eight tiles at two levels of detail](alta-streamed.png)

The Alta test area from the north-north-east, drawn from eight tiles: six at 4 m between samples in front and two at 8 m behind. A frame from the render test, 1280 by 720 pixels.

## The pyramid

The pipeline publishes terrain as a quadtree of tiles ([ADR 010](../../adr/010-tile-addressing-and-encoding.md), [how it is built](../pipelines/terrain-pyramid.md)). Every tile has 513 by 513 samples. A level 0 tile has samples 1 m apart and covers 512 m. Each level above doubles the spacing, so one tile at level `L` covers the same ground as four tiles at level `L - 1`. The test area has 124 tiles over nine levels.

`manifest.json` lists the tiles that exist. The client reads it once (`pyramid.ts`) and from then on knows every tile's address, its place in the world and its URL without asking the server anything. A manifest in a format the client does not know is refused, and the page falls back to the stand-in hills.

## Where the tiles come from

The page looks for a pyramid in two places, in order (`PYRAMID_URLS` in `main.ts`), and uses the first whose manifest loads.

1. **The whole range, through the tile Worker.** The tiles are in a private Cloudflare R2 bucket ([ADR 018](../../adr/018-storage-and-compute-host.md)). A small Worker reads them out at `/terrain/<version>/` and lets only the page's origin read them ([ADR 027](../../adr/027-tiles-through-a-worker.md), [the free-tier budget](../pipelines/free-tier-budget.md)). The version is `wasatch-2`: 30,308 tiles, 3.30 GB, [built and uploaded by one workflow](../pipelines/terrain-box.md#publishing-it).
2. **The Alta test area, served with the page.** The Worker answers a fixed number of requests a day on the free plan. On a day when it has none left, or when it cannot be reached, the page still shows real ground.

If neither loads, the page falls back to the stand-in hills.

**Nothing is added to a tile's address.** The Worker refuses a query string, so every file has one address and a browser or a cache holds it once. A version's files never change, and are sent with a year's cache lifetime. Changed terrain is a new version folder and a one-line change to the page.

**The page opens on Little Cottonwood Canyon.** The whole range is 131 km from end to end, and a view that framed all of it would show nothing. `openingViewOf` in `view.ts` opens 9 km from a point between Alta and Snowbird when the pyramid holds that point, and frames the whole pyramid when it does not, as for the test area. The camera's target is kept inside the rectangle of built ground (`Pyramid.bounds`), which for the range is tall and narrow.

## One tile, from bytes to heights

`fht1.ts` decodes a tile in one pass, [in a worker](#off-the-pages-thread): join the low and high bytes of each value, undo the sign fold, and add back the running sums along the row and down the column. The 16-bit numbers are kept as they are, with the tile's base and step beside them: a height in meters is `base + stored × step`, and a stored 65,535 means "no data here". The camera's ground lookup and the vertex shader both do that sum when they read a sample, so neither holds the heights as floats. The test area's coarse tiles are mostly that, because a level 8 tile is 131 km wide and only 4.6 km of it was built.

**Ground that never was 16 bits is made so.** The stand-in hills of the render test are worked out as floats. `storeHeights` in `heightmap.ts` rounds such ground to 16 bits over its own range: the base is its lowest height and the step is its range over 65,534, which moves a height by half a step at most, 5 mm for the hills. There is then one kind of heightmap, one texture format and one shader, and the hills test the path real tiles take. A second, float path was the other choice, and it would have been drawn by nothing but tests.

**Compression depends on the host.** ADR 010 stores tiles with brotli and lets the storage host undo it with a `Content-Encoding` header, which page code cannot do. The Worker sends that header, so the whole range arrives as brotli and the browser undoes it. GitHub Pages cannot send that header for a stored file. The test area's copy served with the page is therefore built with the gzip fallback the ADR names (`pyramid.py --compression gzip`, 16.8 MB against 14.9 MB), and the loader undoes gzip itself with the browser's `DecompressionStream`, which works in a worker too. It looks at the first bytes to tell which it was handed, so the same client reads both hosts.

## Choosing tiles

`select.ts` walks the quadtree from the coarsest tile down, once per frame. At each tile it asks one question: **how wide is one of this tile's grid cells on screen, at the tile's nearest point?**

```
cell pixels = spacing × (drawing height / (2 × tan(fovY / 2))) / distance
```

If that is at most `MAX_CELL_PIXELS` (2), the tile is detailed enough and is drawn. If not, its four children are considered in its place. Ground near the camera ends up drawn from fine tiles and distant ground from coarse ones, and the triangle count follows the screen, not the size of the range.

- **Distance** is from the camera to the nearest point of the tile's box: its footprint on the map, from its lowest to its highest ground. A loaded tile knows its own height range. A child that is not loaded yet borrows its parent's.
- **Off-screen tiles are not drawn.** A tile whose box is wholly beyond one edge of the view, or behind the camera, is off screen. So is one that the whole view lies to one side of along some other direction, which is what rules out a large tile past a corner of the screen: its corners are beyond different edges, and the edges alone cannot tell. And so is a tile none of whose children is on screen, since all its ground lies in them.
- **Tiles just off screen are asked for, and not drawn.** See [asked for ahead](#asked-for-ahead).
- **A tile the manifest does not list is never asked for.**

## Streaming

`stream.ts` asks for the tiles a view lacks, the ones just beyond its edges and the ones [where the camera is going](#asked-for-where-the-camera-will-be), six at a time, and keeps what it has loaded inside a [memory budget](#the-memory-budget). The fetching and decoding happen [off the page's thread](#off-the-pages-thread).

**A tile is replaced by its children only when every child the view can see is loaded.** Until then the tile itself stays on screen. This one rule gives three things:

- **No holes.** The view is whole from the moment the first tile arrives, and sharpens in place. Opening the page fetches levels 8, 7, 6 and so on in turn. The coarsest tiles are 2 to 10 kB each, so there is a picture almost at once.
- **No ground drawn twice.** A tile and its children are never on screen together.
- **Failure is soft.** A tile that fails to load is not asked for again, and its parent stays in its place. The page shows slightly coarser ground there instead of an error.

Each frame replaces the list of tiles waiting to be fetched, so tiles the camera has already moved away from are dropped before they cost a download. **A tile already on its way is given up** the moment a view stops asking for it: its download is aborted and its place goes to a tile the new view wants. Giving a tile up is not a failure, so it is fetched again if the camera comes back. When a tile arrives the page draws one more frame. Nothing else redraws, as before.

## Asked for ahead

A tile used to be asked for only once it was on screen. In a pan that is too late twice over. The tile that scrolls in is not there yet, and because a tile is replaced only by all of its visible children together, its parent went back on screen over the sharp tiles beside it until it arrived. The bench of [a tile that arrives late](#a-tile-that-arrives-late) counted that 20 times in a 4.5 km pan, at any speed and on any connection ([issue 86](https://github.com/carsonbentley/facet/issues/86)).

**Selection now walks a view a quarter wider and higher than the screen** (`AHEAD_MARGIN` in `select.ts`, 0.25: a quarter of the way from the middle of the screen to each edge, added beyond that edge). Ground in that ring is walked exactly as ground on screen is, down to the tiles that would be drawn there, with three differences:

- **Nothing in the ring is drawn.**
- **Nothing on screen waits for it.** A tile is still replaced as soon as every child on screen is loaded. A child in the ring is asked for and not required.
- **It is fetched last.** Each frame's list has the tiles the view needs now first and the ring's after them, so a tile ahead never takes a connection from one on screen.

A tile in the ring is in use like any other the view asks about, so the budget does not drop it, and it gets its textures when it arrives. When it scrolls in, it is drawn in that frame.

**Why a quarter.** The pans of the bench again, each with every margin. The number is how many times a coarser tile went back over finer ones in the pan, and in brackets how many finer tiles went on screen late.

| Pan, 400 m from the ground | Tile delay | No margin | 0.1 | 0.15 | 0.25 | 0.35 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 150 m a second | 80 ms | 20 (87) | 0 | 0 | 0 | 0 |
| | 200 ms | 20 (89) | 0 | 0 | 0 | 0 |
| | 500 ms | 20 (91) | 1 (10) | 0 (2) | 0 | 0 |
| 150 m a second, the camera turned 45 degrees | 80 ms | 24 (72) | 0 | 0 | 0 | 0 |
| | 200 ms | 23 (75) | 0 (3) | 0 (1) | 0 | 0 |
| | 500 ms | 20 (78) | 15 (51) | 3 (10) | 0 (3) | 0 (1) |
| 150 m a second, looking along the ground | 80 ms | 6 (21) | 0 | 0 | 0 | 0 |
| | 200 ms | 6 (19) | 0 | 0 | 0 | 0 |
| | 500 ms | 5 (17) | 0 (2) | 0 | 0 | 0 |
| 900 m a second | 80 ms | 20 (91) | 1 (11) | 0 (2) | 0 | 0 |
| | 200 ms | 13 (75) | 17 (81) | 11 (53) | 0 (10) | 0 (2) |
| | 500 ms | 6 (34) | 7 (40) | 8 (40) | 11 (47) | 7 (38) |

The table is of tiles asked for only where the camera is, as they were when the margin was chosen. 0.15 is enough for an ordinary pan at 200 ms a tile, which is what the issue asked for. 0.25 also holds at 500 ms a tile and for a pan six times as fast at 200 ms, and costs little more memory. No ring of one width helps the last row: at 900 m a second the ground crosses the whole screen in under a second, and a tile half a second on its way is passed before it lands. That row is what [the next section](#asked-for-where-the-camera-will-be) is about.

**The ring also puts the swap on time.** Without it nearly every finer tile of a pan went on screen late, closer than band 1.5 of its own. With it none does in an ordinary pan: its levels change in the ring, before they are seen.

**What it costs.** Memory: 10 to 32 more tiles in use by a view over the whole range, each with its heights only unless it has just arrived, which is 5 to 16 MB. The [budget](#the-memory-budget) numbers below include it. Downloads: flying the length of the range fetches 9% to 20% more tiles than it did, the ones in the ring that the camera never turned to. Time: choosing tiles takes 0.2 ms in the middle frame of the bench's pan, as before, and 1.6 ms in the worst, of a budget of 2 ms.

**Two faults the bench found on the way**, both of which put a coarser tile back although nothing was missing:

- **A tile leaving the screen by a corner.** Its box could not be ruled out, each of its children's could, and so it was drawn itself for a frame, over where they had been. A tile with no child on screen is now off screen.
- **A large tile past a corner of a turned view.** The 4 km tile beside the one under the camera was taken to be on screen when it was not, its unloaded child was waited for, and the 8 km tile above both went back over the whole screen. The test for off screen now also tries the directions square to a box's edges and the view's corner rays, which together with the view's edges and the box's faces are all a box and a view can be told apart by. Of 20,000 made-up boxes around made-up cameras, 3.4% were neither in view nor ruled out by the edges alone, and 0.5% are now.

The corner of the page says what is on screen: how many tiles, the range of sample spacings, how many tiles are still on their way, and how many tiles and megabytes are held against the budget.

## Asked for where the camera will be

The ring is the same width whatever the camera does. A pan that covers more ground than that in the time a tile takes reaches its tiles before they do, and a coarser tile goes back over sharp ground: 11 times in the bench's pan at 900 m a second with half a second a tile ([issue 89](https://github.com/carsonbentley/facet/issues/89)). Nearly every tile that pan asked for was passed before it landed, and 46 of 76 fetches were given up.

**Selection is now told how far the camera will have moved by the time a tile asked for now arrives**, and asks for the ground the view passes over on its way there (`lead` in `select.ts`). It is the ring's rule carried along the camera's way:

- **Off screen is asked of the whole way.** A tile is out of reach only if it is beyond the same edge of the widened view from where the camera is and from where it will be. Then it is from everywhere between.
- **The level is the one the camera will need when it is closest.** A tile's distance is the least from five places along the way. A drawn tile the camera is coming closer to has its children asked for while it is still fine enough itself.
- **What is drawn does not change.** A tile on screen is drawn for where the camera is. The lead only adds to what is asked for, after the tiles the view needs now.

**How far** is the camera's speed times how long tiles are taking, both measured by the stream (`leadOf` in `stream.ts`):

- **Speed** is the eye's move over the views of the last 150 ms. That takes in the frames drawn for a tile that arrived, in which the camera has not moved, and ends 150 ms after a pan stops.
- **Only a move without a turn counts.** If any of those views is turned differently, there is no lead: where an orbiting view will be is not its eye's move carried on. A zoom is a move without a turn, and is led like a pan.
- **How long a tile takes** is the slowest of the last eight, from asking to having it. So the lead is nothing on a connection that keeps up, and grows with the delay.
- **Times 1.5** (`LEAD_SLACK`), because a tile also waits its turn behind the six being fetched. Chosen from the table below.
- **Never more than a second of the camera's move**, and for a camera coming down never more than half the way to the nearest ground on screen: a zoom slows as it closes in, and its speed carried on would put the camera under the ground.

**What it does.** `client/bench/late.mjs` again, each move with the lead and, in brackets, with tiles asked for only where the camera is. The first number is how many times a coarser tile went back over finer ones, the second how many finer tiles went on screen late.

| Move, 400 m from the ground | Tile delay | Put back | Late | Fetched | Given up |
| --- | ---: | ---: | ---: | ---: | ---: |
| Pan at 900 m a second | 200 ms | 0 (0) | 0 (10) | 58 (57) | 1 (2) |
| | 500 ms | 0 (11) | 14 (47) | 57 (76) | 6 (46) |
| The same, camera turned 45 degrees | 200 ms | 0 (15) | 5 (56) | 38 (40) | 0 (2) |
| | 500 ms | 2 (5) | 18 (41) | 38 (44) | 0 (6) |
| The same, back the other way | 80 ms | 1 (10) | 18 (53) | 60 (61) | 1 (2) |
| | 200 ms | 2 (14) | 20 (65) | 61 (61) | 1 (5) |
| | 500 ms | 2 (4) | 30 (33) | 57 (49) | 8 (15) |
| Pan at 450 m a second | 500 ms | 0 (1) | 2 (17) | 58 (57) | 1 (3) |
| Pan at 150 m a second, any of the three ways | 80 to 500 ms | 0 (0) | 0 (0 to 3) | the same, but 40 (35) along the ground at 500 ms | 0 to 5 (0 to 1) |
| Zoom in, halving each second | 200 ms | 0 (0) | 0 (2) | 55 (47) | 3 (2) |
| | 500 ms | 0 (0) | 13 (12) | 46 (36) | 9 (1) |
| Zoom in, halving each quarter second | 80 ms | 0 (0) | 8 (12) | 56 (45) | 11 (4) |

- **The issue's pan puts nothing back** at 200 ms and at 500 ms, and brings a third as many tiles on screen late. It also fetches fewer tiles, because it no longer asks for ones it will have passed.
- **The pan back the other way was worse than the issue knew.** The camera looks north, so that pan brings ground in at the far edge of the screen, where the ring is thinnest in time: it put a tile back ten times even at 80 ms a tile. With the lead, what is left is in the pan's first half second in all but one case. The bench's pan starts at full speed from rest, and no rule can ask for a tile before the camera has moved.
- **A lead of 1 times the delay** left 3 put back and 22 late in the issue's pan at 500 ms. 2 times gave 0 and 13, against 0 and 14 for 1.5, for more tiles held.
- **A zoom gains little and wastes a little.** It is on time on a good connection already. Led, a fast zoom fetches up to 11 tiles it then gives up, because a zoom that slows does not arrive where its speed pointed.
- **What is still late** at half a second a tile is at the limit of six fetches at a time: they bring twelve tiles a second, and the pan needs eleven.

**What it costs in memory, and the guard.** The tiles on the way are in use, so the budget cannot drop them. The [budget](#the-memory-budget) flights are flown with no lead, as before. A flight made to be the worst for it, over the shoulder from 6 km at 13.5 km a second across the range's corner with a second a tile, has 262 tiles in use in one view on the laptop screen against 126 with no lead, and 350 against 107 on the phone screen.

So the lead is shortened as a view fills its budget. While the view's tiles take more than 85% of the budget the lead loses a twentieth of its full length each frame, while they take less than 70% it gains a hundredth, and between the two it stays, which is where it settles. With that the same flight needs 211 MB of the laptop's 512 and 235 MB of the phone's 256, and fetches 474 and 888 tiles against 376 and 596 with no lead. A phone's low views fill most of its budget by themselves ([issue 74](https://github.com/carsonbentley/facet/issues/74)), so a phone is led only where it looks down. A first guard, which set the lead anew each frame by the memory in use, let tiles go that it asked for again a moment later, after they had been dropped: one flight fetched 17,393 tiles in place of 682.

**What it costs in time.** Choosing tiles took 3.1 ms in the worst frame of the pan below and 2.9 ms without the lead, in the same hour on the same machine, which is inside what that number moves by from run to run.

**Not seen on a real connection.** The delays are the bench's, a fixed time for every tile. How well the slowest of eight stands for a real connection's next tile has not been measured. The page was looked at on a real GPU and a phone on December 17, 2026 and looked right, with no timing taken ([issue 76](https://github.com/carsonbentley/facet/issues/76)).

## Off the page's thread

The page has one thread for input, for choosing tiles and for telling the GPU what to draw. Work done there for a tile that happens to arrive is taken out of a frame.

**Workers do the fetch, the gzip and the decode.** `decode-pool.ts` keeps two workers running `decode-worker.ts`. The page sends a worker a tile's URL. The worker downloads the file, undoes the compression, decodes FHT1, works out the tile's normals (`normals.ts`, about 3 ms) and sends back the 16-bit heights and the normal texture. The buffers are moved, not copied, so handing over 1.3 MB costs the page nothing. A tile goes to whichever worker has the fewest under way. One worker would keep up with six downloads. The second is there so that a tile landing while another is being decoded does not wait. The same workers work out again the normals of a tile that [lost them](#normals-back-before-they-are-needed).

- **Giving a tile up reaches the worker**, which aborts the download and sends no answer.
- **If a worker cannot start**, the page loads tiles itself, as it did before, and says so in the console. The tiles the failed worker had are loaded again on the page.

**What is left on the page is the upload**: one texture write of half a megabyte for the heights and one of 0.8 MB for the normals, 0.7 ms together. It used to be 3.2 ms, because the renderer first searched every tile for samples with no data, to swap them for a height the GPU could take. That search cost more than the decode did. Now the heights go to the GPU as the 16-bit numbers the file holds, 65,535 included, and the page does not touch them at all.

### The frame-time budget

At 60 frames a second a frame has 16.7 ms. This is how M3 splits it on the page's thread:

| Part of a frame | Budget | Worst measured |
| --- | ---: | ---: |
| Choosing tiles (`select.ts`, `stream.ts`) | 2 ms | 1.6 ms |
| Tiles that arrive: placing and uploading them, and measuring their edge normals again | 6 ms | 5.1 ms (4.9 ms as the code is now) |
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

The normal texture ([ADR 020](../../adr/020-normals-for-lighting.md)) came after this table. With it the same pan measured 1.2 ms a tile on the page, 95 ms over the whole pan and 4.8 ms in the worst frame (`pan-normals.json`). With heights kept in 16 bits it measures 0.9 ms a tile, 68 ms over the pan and 3.2 ms in the worst frame (`pan-heights16.json`). With a tile's textures made in the first frame that asks about it, and not when it arrives, it measures 0.9 ms a tile, 67 ms over the pan and 3.8 ms in the worst frame (`pan-textures.json`). With tiles [asked for ahead](#asked-for-ahead) it measures 0.9 ms a tile, 72 ms over the pan and 5.0 ms in the worst frame, because tiles that used to arrive one after another as each scrolled in now arrive together, and choosing tiles went from 0.8 ms to 1.6 ms in its worst frame (`pan-ahead.json`). With [edge normals measured across the edge](#slopes-across-a-tiles-edge) it measures 1.3 ms a tile and 99 ms over the pan, of which 28 ms is that measuring, and 4.9 ms in the worst frame, because a frame that has already spent a millisecond on its tiles leaves the edges to the next one (`pan-edges.json`).

**What these numbers are not.** No frame is drawn in this measurement. The test browser has a software GPU that would spend longer on the triangles than on everything above, so the third row of the budget is not checked. The local server answers at once, so no tile was given up on the way. On a real connection a fast pan gives up many. A real GPU, a phone and a real network are still to be measured ([issue 76](https://github.com/carsonbentley/facet/issues/76)). The full results are in `client/bench/results/`.

## The memory budget

Without a limit the page would keep every tile it ever drew. One flight along the crest of the whole range loads 2,934 tiles, which is 5.1 GB. `stream.ts` therefore counts what it holds and drops tiles to stay inside a written budget (`budget.ts`).

**What a tile costs.** Every tile is 513 by 513 samples. Its heights are 0.5 MB on the CPU, which the camera reads to stay on the ground. A tile that is drawn also has its textures: 0.5 MB for the same heights on the GPU and 0.76 MB for the normals it is lit with. That is 1.77 MB for a tile on screen and 0.5 MB for a tile that is only held. Both copies of the heights are the 16-bit numbers of the tile's file. While they were 32-bit floats a tile cost 2.77 MB. The index buffer all tiles share is 6.0 MB once, and is not counted. (A megabyte in this section is 1,048,576 bytes, as in the page's readout.)

**The budget.**

| Device | Budget | Tiles with textures | Most one view needed |
| --- | --- | --- | --- |
| Laptop or desktop | 512 MB | 289 | 240 MB: 185 tiles, 116 of them drawn, on a 2880 by 1800 screen |
| Phone | 256 MB | 144 | 175 MB: 146 tiles, 80 of them drawn, on a 1179 by 2556 screen |

A browser does not tell a page how much memory it may use, so the page sorts the device into one of the two rows: a phone if the browser reports 4 GB of memory or less, or reports nothing and the main pointer is a finger.

The last column is measured, not estimated. The test flies the whole range's manifest through the real selection code at both screen sizes, four ways: low along the crest, skimming the ground, over the shoulder and looking down. The low views need the most, because they see fine tiles in front and every coarser level behind them out to the horizon. Looking down needs 77 tiles on the laptop screen, 89 MB. What a view needs is the textures of the tiles it draws and the heights of every tile it uses, which since [issue 86](https://github.com/carsonbentley/facet/issues/86) includes the tiles [asked for ahead](#asked-for-ahead), just off screen. Those are 15 of the laptop's 185 tiles and 20 of the phone's 146, and 8 MB and 10 MB of the totals.

**Textures only for what is drawn.** From a third to over half of the tiles a view uses are not on screen. Most are the coarser tiles above the drawn ones, and the rest the ring of tiles asked for ahead. Selection walks through them for their height range, and they go back on screen when the camera pulls away or turns toward ground that is not loaded yet. They do not need textures until then:

- **A tile gets its textures in the first frame that asks about it after it arrives**, not when it arrives. A tile the camera has left by then is never uploaded.
- **After 30 frames off screen a tile loses its heightmap texture.** That texture is a copy of the heights the tile keeps anyway, so one texture write brings it back, a fraction of a millisecond.
- **After 600 frames in which it was neither on screen nor close to being, it loses its normals too.** Bringing those back means working them out again from the heights, about 3 ms. That is why they are kept twenty times longer.
- **It is back on screen in the same frame it is needed.** The renderer makes again whatever a tile lacks before it draws it, and the picture is the one a tile that never lost anything gives, byte for byte.

Frames are counted, not seconds, because the page draws only when something changes. While the camera moves, the tiles just above the drawn ones go on and off screen every few frames, and keep everything. The tiles that lose their normals are the coarse ones far above what is drawn, which come back rarely.

### Normals back before they are needed

A tile that has lost its normals and is needed on screen cannot wait for them: it is there because a finer tile is missing or the camera pulled away, and nothing else covers that ground. Working them out in the frame that draws it costs the page's thread about 3 ms, half of what a frame has for its tiles, and a zoom out brings several such tiles back together. From 300 m to 80 km over the whole range's manifest it happened 32 times on the laptop screen and up to 6 times in one frame ([issue 85](https://github.com/carsonbentley/facet/issues/85)).

So the stream asks for them a little before. Selection names the tiles that are not drawn and that a small move of the camera would draw (`soon` in `select.ts`):

- **A tile the camera has nearly pulled far enough away from**: it is drawn from the distance at which its cells are 2 px wide, and counts as close from three quarters of that distance (`NEARLY_FINE_ENOUGH`).
- **A tile with a child just off screen that is not loaded.** A pan or a turn that way puts the tile back over its children until the child arrives.
- **A tile just off screen that would be drawn there**, one of the ring [asked for ahead](#asked-for-ahead).

Such a tile keeps its normals however long it waits. One that has lost them is sent to a decode worker: a copy of its 16-bit heights goes over, half a megabyte, and the normal texture comes back without a copy. The next frame that uses the tile puts the texture on the GPU, and its [edges are mended](#slopes-across-a-tiles-edge) then, so the frame that draws it has only its heights to upload. A tile that is drawn before the worker answers is worked out on the page as before, and the worker's answer is dropped. Without workers it is always so.

Nothing is asked for that the budget has no room for. Tiles the view has left make way for the normals as they do for anything else, but when the tiles the view itself uses fill the budget, normals that came back would be freed again in the same frame.

Measured over the whole range's manifest, with a worker taken to answer three frames after it is asked (a guess on the slow side: the work is 3 ms):

| Normals worked out on the page | Laptop, before | Laptop, now | Phone, before | Phone, now |
|---|---|---|---|---|
| Zoom out, 2% a frame | 40 | 0 | 22 | 0 |
| Zoom out, 10% a frame | 38 | 1 | 21 | 1 |
| Zoom out, 25% a frame | 38 | 10 | 22 | 4 |
| Turn on the spot, 1 degree a frame | 18 | 0 | 9 | 0 |
| Pan, 20 m a frame at 400 m | 4 | 0 | 0 | 0 |
| The four flights, 10 m a frame | 5 at most | 0 | 3 at most | 0 |

A wheel notch is 10%, so 2% a frame is a wheel turned steadily, and 25% a frame goes from 300 m to 80 km in under half a second. Most of the gain in the flights, the turn and the pan is from tiles that keep their normals because they are close to being drawn, and the zoom out's is from the workers: with the workers off and the keeping on, the 2% zoom out still works 32 out on the page.

It costs memory: at the zoom out's worst view the tiles in use take 192 MB on the laptop screen where they took 178 MB, and 121 MB for 115 MB on the phone. The low flights, which are the views that come closest to the budgets, are unchanged at 309 MB and 228 MB. The pan benchmark's worst frame is 5.2 ms where the code before measured 5.1 ms, 21 runs of each taken in turn on one machine (`pan-rebake.json` has seven of them). A pan of five seconds frees no normals, so this only says that naming the close tiles costs nothing that shows.

With textures on every tile the worst laptop view would hold 327 MB and the worst phone view 258 MB, which is more than the phone's budget. They need 240 MB and 175 MB, a quarter to a third less.

**What is dropped.** Once a frame, if the total is over the budget, tiles are dropped until it is not: **the tile used longest ago goes first**. Of tiles last used in the same frame, the finest go first, because a view that comes back is whole again as soon as its coarse tiles are there.

**What is never dropped.** A tile the latest frame used. That is more than the tiles on screen:

- the tiles drawn,
- the coarser tiles above them, which selection walks through to reach them and which go back on screen the moment the camera pulls away,
- tiles that have arrived and wait for the rest of their four before they can replace their parent,
- the tiles just off screen that were asked for ahead.

Selection asks the stream about exactly these tiles and no others, so each question is recorded as a use. Nothing else has to keep track.

**The view comes before the budget.** A tile the latest frame used is never dropped, because dropping it would only fetch it again in the next frame. If the tiles of one view alone pass the budget, the ones that are not on screen lose their textures at once, without waiting for 30 or 600 frames. If that is still not enough, the total stays over until the camera moves on. No view measured comes to that. On the laptop screen the worst view leaves room for 154 more tiles with textures. On the phone screen it leaves room for 46: low along the crest needs 175 MB, skimming the ground 172 MB, over the shoulder 126 MB and looking down 55 MB. The test asserts that every flight fits its device's budget, and that a flight given a budget of 256 MB on the laptop screen, less than its views held with textures on every tile, stays inside it. The mobile milestone (M12), which draws fewer pixels, widens the phone's margin further ([issue 74](https://github.com/carsonbentley/facet/issues/74)).

**A dropped tile is an ordinary missing tile.** Whatever it has on the GPU is destroyed and its heights released. When the camera returns, selection asks for it again and its parent covers the ground until it arrives, exactly as on first load. The browser's own cache usually still has the file.

## Drawing many tiles

The renderer (`renderer.ts`) draws a list of tiles in one pass, with one pipeline. Every tile is the same grid, so all of them share one index buffer. A tile owns its heightmap texture, its normal texture and a 128-byte uniform block, from the frame before it is first drawn and for [as long as it stays near the screen](#the-memory-budget). See [Frame](frame.md) for the layout.

**One color scale.** The height tint runs over the whole pyramid's height range, from the manifest, and not each tile's own. A height is the same color in every tile, so colors meet at the seams.

**Missing ground.** A sample with no data is uploaded as a number no height is stored as. The vertex shader stands such a vertex on the floor, and the fragment shader discards every triangle that has no ground at any corner. A triangle with ground at some corners is a [wall](#walls-where-the-ground-ends). Slopes beside missing ground are measured one-sided, from the side that has ground, and a missing sample is given the average normal of its neighbors, so that the ground beside a hole is not lit as if the hole were level.

**Seams between levels.** Two neighbors of the same level share their edge samples exactly. A coarser neighbor has only every second one. Morphing, below, makes both draw the same edge. One thing is left: the fine tile has a vertex in the middle of each of the coarse tile's edge cells, and the rounding of two meshes that meet that way can leave a single pixel of sky. Each tile therefore hangs a **skirt** from its four edges: a wall four cells deep, colored like the edge above it. From above it is hidden behind the neighbor, and where there is a pixel of sky it fills it with ground color. The skirt's vertices need no data: they are numbered after the grid's own, and the shader places each one under its edge sample. The skirt also covers the larger gap beside a tile that is still on screen closer than its level allows, because its children have not arrived.

### Walls where the ground ends

The ground is a sheet with nothing under it, and its underside is not drawn. Where it ends, a camera low over the ground would look under it, at sky where there should be mountain and at the skirts between tiles from the wrong side. So where the ground ends, a wall closes it down to a floor ([ADR 023](../../adr/023-walls-where-the-ground-ends.md)). The floor is one height for the whole pyramid: a tenth of its height range below its lowest ground (`FLOOR_BELOW` in `stream.ts`). The built area is drawn as a solid block on a base.

The wall is made from the mesh as it is:

- **Inside a tile**, a vertex with no data stands on the floor, so the triangles between it and the ground slope from the ground's edge to the floor one cell out. At 1 m that is a meter of run for a hundred or more of fall.
- **On an edge with no tile beside it in the pyramid**, the tile's skirt is the same wall: what the tile's own mesh would draw if the tile went on past the edge with samples that have no data. The stream tells each tile which of its edges those are. [How it is placed](#the-wall-on-a-tiles-open-edge) is below.
- No skirt hangs below the floor.

A wall is one plain color, `(0.11, 0.14, 0.17)` in linear light, with no light and no contour lines on it. It is a cut through the ground and not a slope. A pixel is wall if the triangle it is in has a corner with no ground. The vertex shader passes down how much ground each vertex has, 1 or 0, and the value blended across a triangle is below 1 exactly on those triangles.

A tile made without walls is drawn with the ground left open, as it was: the triangles that would be wall are discarded.

## Changing level without a pop

A coarse tile keeps every second sample of the tiles under it. When it is replaced by its four children, the samples in between come back, and on rough ground they sit meters off the line between their neighbors. Drawn as they are, the ground jumps in that one frame. [ADR 011](../../adr/011-level-of-detail-changes.md) records the method chosen against it and the ones turned down.

**What is drawn at a point depends on the point's distance from the camera, and not on which tile draws it.** Near the camera that is the tile's own samples. Farther away it is the shape of the next coarser level, then the one after, changing smoothly from each to the next. A tile can work out any coarser level's shape from its own samples, because the coarser level's samples are among them. So a tile and the children that replace it draw the same ground at the moment of the swap, and so do two neighbors of different levels along their edge.

Distance is counted in **bands**, per tile:

```
bands = distance / (spacing × full detail distance)
full detail distance = (drawing height / (2 × tan(fovY / 2))) / MAX_CELL_PIXELS
```

Band 1 is where the tile's cells are exactly `MAX_CELL_PIXELS` wide, which is where selection starts to draw it. Band 2 is where its parent's are, band 4 its grandparent's. Selection and the shader are handed the same full detail distance (`fullDetailDistance` in `select.ts`), 309 m on a 512-pixel-high frame.

| Bands | What is drawn |
| --- | --- |
| below 1.5 | The tile's own samples |
| 1.5 to 2 | A straight-line mix of the tile's samples and the shape one level coarser, reaching the coarser shape at 2 |
| 2 to 3 | The shape one level coarser |
| 3 to 4 | A mix of one and two levels coarser |
| and so on | Each doubling of distance moves one level up, over the second half of the band |

A tile is 512 cells wide, and on that frame band 1 starts 309 cells away, so one tile often reaches across two or three bands. That is why the rule goes on past one level.

**Heights, in the vertex shader** (`terrain.wgsl`). The shape one level coarser at a vertex is the flat triangle the coarser tile draws over it: the vertex's own height if it stands on a coarser sample, and otherwise a blend of the two or three coarser samples around it. Seven texture reads a vertex. No tile is rebuilt on the CPU and nothing extra is stored.

**Normals, from the tile's normal texture.** The light on a pixel comes from the normal of the ground under it. The normal follows the same rule as the height: the coarser tile's normals at the four samples around the pixel, blended, and mixed with the next level's over the second half of the band. The texture therefore holds one picture of normals for each level: the tile's own 513 by 513, then 257 by 257 for every second sample, and so on down to 2 by 2. A coarser picture is measured over the coarser spacing, as the coarser tile measures its own, so a tile and its parent read the same normals for the same level. The pictures sit side by side in one texture of 770 by 520 texels, the tile's own level in the north-west corner and the others in a column to its east. A pixel costs two filtered reads. Before [ADR 020](../../adr/020-normals-for-lighting.md) the fragment shader worked the slopes out from the heightmap, up to 30 reads a pixel.

**Missing ground and walls.** A corner with no data stands on the floor in the coarser level as it does in the tile's own. The shape one level coarser at a vertex is then the same blend of two or three coarser samples whether they are ground or floor, so a triangle of the coarser level with a corner on the floor is that level's [wall](#walls-where-the-ground-ends), and the finer tile draws the same wall. Whether a pixel is wall follows the level too: ground that is wall one level coarser sinks to the floor and takes the wall's color over the far part of the band, and is that level's wall by the end of it. The edge of the ground does not jump. Before the walls, such ground was left out from the moment the change began.

**Skirts.** A skirt is as deep as the level drawn at that spot needs: four cells of the tile's own up close, twice that one level up. A skirt of one depth would halve in one frame wherever it shows.

#### The wall on a tile's open edge

Where a tile's edge is the edge of the data, the next coarser tile has the same edge inside it, with samples that have no data beyond. Its wall there is the triangles between the ground and those samples: one of its cells wide at the foot. The finer tile has no samples beyond its edge, only a skirt. Until [issue 94](https://github.com/carsonbentley/facet/issues/94) that skirt went straight down, so the wall's foot moved by a cell when one tile gave way to the other.

The skirt of an open edge is now placed as the cells past the edge would be, by the same rule as everything else: what is drawn depends on the distance and not on the tile.

- **Two rings of cells.** The skirt has four rows of vertices. They stand out from the edge as two rings of cells of the level drawn at the wall's foot: a row on the outer side of each ring, one cell out and two cells out, and a row where the diagonal that splits the ring's cells crosses the vertex's line out from the edge. A tile has a skirt vertex for every edge sample, and a coarser level's cell is several samples long. With a vertex on the diagonal, every triangle of the skirt lies inside one triangle of that cell, so the skirt is the coarser tile's wall and not a smoothed copy of it. That matters where the data ends part of the way along an edge.
- **Heights from the morphing rule.** Each vertex has the height the rule gives a sample with no data at its place, with a place outside the tile read as no data. The first ring's outer side is the wall's foot: on the floor at its own level, and rising to half the ground's height over the far part of the band. By then the wall is one straight slope two cells wide, which is the next level's wall. The second ring's outer side is always on the floor.
- **The level is the foot's.** A wall is hundreds of meters tall and seen from close by, so its foot can be several levels coarser than the ground above it. Every vertex under one edge sample takes the level of the floor below that sample.
- **No vertex jumps where it shows.** When the next band starts, the foot is one cell of the new level out, where the second ring's outer side already was. Where the level changes along an edge, a triangle between a column that has changed and one that has not must not stand out of the wall. So the second ring has no width at the start of a band and grows to a cell over the near part, flat on the floor where it is not drawn. The first ring's vertices do jump, along the slope they are already part of.
- **Corners.** The cells are split along the south-west to north-east diagonal, so two walls do not meet the same way at every corner. At the tile's north-east and south-west corner the coarser tile's two walls meet along that diagonal, and the corner's skirt vertices stand out along it. At the other two corners the walls end square and three more triangles join them. The pieces of skirt between samples are split along the same diagonal as the cells.
- **Cost.** 16 more vertices for each edge sample of a tile, 8,208 on 263,169, and no more texture reads a vertex. The index buffer is one for all tiles.

Six level changes with such a wall filling much of the frame, each a 2 m tile giving way to its 1 m tiles, 768 by 512 pixels:

| Change | Pixels changed clearly | Pixels turned from sky to wall or back |
| --- | ---: | ---: |
| North edge, seen at an angle (the view of issue 94) | 0.03% (0.14% before) | 6 (408 before) |
| North edge, seen straight along the wall | 0.03% | 2 |
| North-west corner | 0.003% | 5 |
| North-east corner | 0.004% | 3 |
| South-east corner | 0.03% | 1 |
| South-west corner | 0.02% | 1 |

What changes still is on the ground and not on the wall: the same few steps of flicker on contour lines as at any level change.

#### An inside corner of the built area

A tile's wall is worked out as if every place past its open edge had no data. At an inside corner of the built area that is not so. Three tiles meet at the corner and the fourth is missing. Two of the three have an open edge that ends at the corner, and each has the other's ground along the line its own wall's last cell runs up to. The coarser tile that holds the corner inside it has that ground, and closes the corner with one cell of its own: two triangles, split along the south-west to north-east diagonal like every cell ([issue 95](https://github.com/carsonbentley/facet/issues/95)).

What the two finer tiles make of that cell depends on which quarter is missing:

- **North-east or south-west of the corner.** The diagonal runs from the corner out into the missing quarter. Each of the coarser tile's two triangles then has the corner, one tile's edge sample and the floor, so each tile has what it needs for one of them and draws it as it is. Its other triangle goes down to the floor where the coarser tile has the other tile's ground, and so lies under and behind the triangle the other tile draws. The two walls cross, and what shows is the coarser tile's corner. Nothing is done here.
- **North-west or south-east of the corner.** The diagonal joins the two tiles' edges. One triangle is ground, between the corner and an edge sample of each tile, and the wall hangs from the diagonal. Neither tile has both samples. Each drew its own wall down from its own edge, and where the coarser tile has a triangle of ground the two left a notch as deep as the wall is tall and one cell wide.

For the second kind a tile is told the ground past its corner (`corners.ts`, `beyond_at` in `terrain.wgsl`). The tile whose east or west edge ends at the corner gets ten heights of the tile across the corner, along the line of its own north or south row: the samples 1, 2, 4 and so on out to 512 from the corner. A wall of each level asks for the sample one of its cells out and the one two cells out, so those are all it can need. With them the tile's skirt draws the coarser tile's cell whole, the triangle of ground and the wall under it. The tile whose north or south edge ends at the same corner is told nothing, and its wall there lies inside the first tile's. One tile draws the corner, so the triangle of ground is not drawn twice with two tiles' light on it.

The heights come from whatever loaded tile holds them, as the samples for edge normals do: the tile across the corner, or else the finest loaded tile above it, where a sample that tile does not have is read off the line between two it has. The stream looks again when another tile has arrived. Until any tile is there, the wall is as it was before. The heights are 80 bytes in the tile's uniform block.

**What it measures.** The test cuts a quarter out of the test area, four ways, so that the corner of the L that is left is in the middle of a 2 m tile.

- At an ordinary level change the corner cannot be seen at all. A wall's cells are those of the level its foot's distance calls for, which selection keeps to a pixel or two, and the corner is one cell. With the 2 m tile giving way to its three 1 m tiles, seen from the missing quarter, 0.02% to 0.04% of the pixels change clearly and 2 to 6 turn from sky to wall or back, which is the flicker on contour lines of any level change. It was the same before tiles were told anything.
- It shows when tiles arrive late and close by, because a tile that is held coarser has larger cells. With the camera 300 m from the corner, looking down into it, and only 4 m tiles arrived, the corner is a cell of 4 m. When the 1 m tiles arrive they start in the 4 m tile's shape. Within 40 pixels of the corner, the surface was then more than 3 m off at 499 pixels where the missing quarter is the south-east one and at 457 where it is the north-west one, and by up to 11 m. Told the ground past the corner, it is off at none. For the other two quarters it is none either way.

**What is left.** The triangle of ground in the corner is lit from the normals of one tile's edge, as every skirt is, where the coarser tile lights it from its own samples. In the late view above 11 to 24 pixels by the corner still change color clearly, from 64 to 107 before. And a tile is told nothing about a tile that touches it at a corner only, with neither tile between them there: its two walls go to the floor under that tile's ground.

Found on the way and not part of this: a line of single sky pixels down a wall, farther along it ([issue 98](https://github.com/carsonbentley/facet/issues/98)). It is mended, as [below](#where-the-level-changes-along-a-wall), and the inside-corner test counts sky over the whole frame.

#### Where the level changes along a wall

A wall is tall and seen from close by, so the distance at which one band ends and the next begins often crosses it, from its top to its foot. The triangles there have corners of two levels: on one side a vertex at the very end of a level's change into the next, and on the other a vertex at the start of that next level. Their heights agree, because the end of one change is the start of the next. That is the whole rule.

Whether there is anything to draw at a pixel did not follow it. Each vertex passes down how much ground it has at its own level and at the next coarser one, and the fragment shader mixed the two by how far the pixel is into its band. Across such a triangle the two numbers of one corner are not for the same levels as the two of another, so the blend of them means nothing. In the outer half of a wall, where a level has no ground and the next coarser one has, it came out as "nothing here" in a strip a pixel wide, and those pixels were thrown away: up to 38 sky pixels in a frame of 768 by 512, in a broken line down the wall. [Issue 98](https://github.com/carsonbentley/facet/issues/98) took it for a gap between the walls of two tiles. It is inside one tile's wall, and the two places it was found at are 192 m and 304 m from the nearest tile corner, both about 1,220 m from the camera. The 2 m tile's second band ends at 1,236 m, counted to the floor under the wall.

Now each vertex also passes down the two already mixed, by how far the vertex itself has changed (`present` in `terrain.wgsl`). Like the height, that number is the same at a vertex from whichever of the two levels it is worked out, so it can be blended across any triangle. A pixel is drawn if it is above nothing. The pair is still passed down for the wall's color, which is the same from either side.

Over 48 frames along the four edges of the test area, a low camera closing in by 1.3% a frame across a level change, 276 sky pixels had something drawn above and below them in 24 of the frames. Now none has. Nothing else in those frames changed: 348 pixels differ, all of them sky that is now wall, the other 72 at the foot of a wall with only sky below.

**How much is left.** The render test finds four level changes, closes in on each to a tenth of a millimeter of camera travel, and compares the frame before with the frame after, 768 by 512 pixels. A pixel has changed clearly if a color channel moved by more than 8 of its 255 steps. The written threshold is **at most 0.06% of the pixels changed clearly, and at most 0.5 steps on average**. It was 0.2% until [slopes on a tile's edge were measured across it](#slopes-across-a-tiles-edge), and 0.1% until [the ground's edge had a wall](#walls-where-the-ground-ends): the second view measured 0.09% then.

| Change | Pixels changed clearly, morphed | Without morphing | Average change, morphed | Without |
| --- | ---: | ---: | ---: | ---: |
| An 8 m tile to four 4 m tiles, from above | 0.04% | 5.61% | 0.21 steps | 2.50 |
| The same tile, low over the ground, with the edge of the area against the sky | 0.05% | 1.92% | 0.09 steps | 0.81 |
| A 4 m tile to four 2 m tiles, low over the ground | 0.04% | 1.65% | 0.07 steps | 0.63 |
| A 2 m tile to four 1 m tiles, opening angle | 0.05% | 1.56% | 0.09 steps | 0.92 |

Along the edges between drawn tiles of different levels, the fine tile's edge is within 0.008 cells of its coarser neighbor's. Unmorphed it is up to 0.52 cells away, about a pixel.

**What is left, and why.** The line along the new tiles' edges, which used to be one of the things left, [is gone](#slopes-across-a-tiles-edge). The patch under the edge of the built area, which was another, [is gone too](#walls-where-the-ground-ends). The pixels that still change are of two kinds, and a third case is outside what morphing can do.

- **Contour lines flicker by a few steps.** A line is one pixel wide and its edge is worked out from how fast height changes between pixels. The rasterizer blends height across a large triangle and across four small ones with slightly different rounding.
- **A wall can move where a tile's edge is the edge of the data.** The finer tile's wall is upright under its edge, and the wall of the coarser tile that takes its place slopes out by one of its cells. Seen along the wall, 0.14% of the pixels changed at one such change, between 2 m and 1 m tiles on the north edge of the test area. None of the four views above has one ([issue 94](https://github.com/carsonbentley/facet/issues/94)).
- **A tile that arrives late.** If the children load after the camera has come closer than band 1.5 of theirs, distance has nothing left to hide them with. Morphing hides a swap made at the distance selection asks for. It cannot hide a download. Such a tile is eased in over time, below.

## Slopes across a tile's edge

A tile has no samples beyond its own edge. When its normals are worked out, the slope at an edge sample is therefore measured over one step, from the inside. The tile on the other side measures the same spot from its side. The two disagree a little, the light does too, and on rough ground that showed as a faint line along every tile edge. It was also what was left of a level change: the parent measured the slope along its middle from both sides, and the four tiles that replaced it met there with one-sided slopes.

**The missing sample is in a tile the page already holds**: the neighbor across the edge. [ADR 022](../../adr/022-edge-normals-from-loaded-tiles.md) records why it is taken from there and not put in the tile's file. `edges.ts` works the normals along a tile's four edges out again with those samples, by the same rule `normals.ts` follows inside a tile, and the renderer writes them over the edge rows and columns of the tile's normal texture. Nothing else of the texture changes, and nothing is stored: about 4,100 normals for a tile, 10 small texture writes an edge.

**Every level has its own edge.** The normal texture holds one picture for each level a tile can be drawn at, and each has an edge. At a level that keeps every fourth sample, the sample beyond the edge is four of the tile's samples away. A neighbor of the tile's own level has all of them.

**A coarser tile will do for the coarser levels.** Beside a tile drawn one level coarser, the tile's own neighbor is often not loaded. The coarser tile has every second sample of that ground, which is what the tile's second level and all coarser ones need. And those are the levels drawn there: ground on that edge is far enough away to be drawn at the coarser tile's level or beyond, whichever tile draws it. So the stream looks for the neighbor of the tile's own level and, failing that, the finest loaded tile above it, which can be the tile's own parent. The coarser tile on the other side of such an edge needs its own neighbor, which is a tile above the finer ones and therefore loaded, since selection walks down through it. When the tile's own neighbor arrives later, the levels that were still one-sided are done then.

**When.** The stream looks at a tile's edges again whenever a tile has arrived since it last looked, for every tile the view uses, the ones on screen first. That includes tiles that have arrived and wait for the rest of their four, so they are usually done before they are drawn. A tile whose normals were freed and worked out again starts one-sided and is done again.

**A little each frame.** Measuring a tile's four edges takes 0.13 ms once the browser has compiled the code, and 1.4 to 3.7 ms the first time, and a tile that arrives gives work to itself and to each of its neighbors. So a frame measures edges only while it has spent less than 1 ms on its tiles, uploads included (`MEND_MS_PER_FRAME`). What is left waits for the next frame. Until its turn a tile has the faint line it had before. While any is waiting the stream says so (`mending`), and the page asks for another frame, as it does while a tile is eased in.

**The same camera at rest still draws the same picture**, whichever order the tiles arrived in and however the work was spread over frames. The test compares them bit for bit.

**What it does to the line.** The pixels on a tile's edge are found by drawing a frame both ways and taking the pixels that differ by more than 2 steps. On those pixels, the frame after a level change differs from the frame before it by this much on average:

| Change | Pixels on new edges | Change there, one-sided | Measured across |
| --- | ---: | ---: | ---: |
| An 8 m tile to four 4 m tiles, from above | 756 | 6.3 steps | 0.4 |
| The same tile, low over the ground | 173 | 6.2 steps | 0.5 |
| A 4 m tile to four 2 m tiles, low over the ground | 302 | 7.4 steps | 0.5 |
| A 2 m tile to four 1 m tiles, opening angle | 168 | 4.0 steps | 0.4 |

For comparison, the whole of each frame changes by 0.07 to 0.21 steps on average, sky included. The test asks for at most 1 step on the edges with them measured across, and at least 3 without.

**What it does not do.**

- **The outer edge of the built area stays one-sided.** There is no ground beyond it to measure with.
- **A tile beside a neighbor that is neither loaded nor covered by a loaded coarser tile stays one-sided on that side.** That is ground beyond the view.
- **A sample with no data keeps the normal it had**, the average of its neighbors inside the tile. It is never drawn.
- **It has been seen on a real screen, not measured there.** The page was looked at on a laptop GPU and a phone on December 17, 2026 and looked right ([issue 76](https://github.com/carsonbentley/facet/issues/76)).

## A tile that arrives late

Finer tiles that go on screen with the camera already closer than band 1.5 of theirs would show their own samples at once, and the ground would sharpen in one frame. [ADR 021](../../adr/021-easing-in-late-tiles.md) records what is done about it.

**How often it happens.** `client/bench/late.mjs` moves a camera through the app's selection and stream over the test area, 60 frames a second on a 1920 by 1080 screen, with every tile a fixed time on its way, and counts the finer tiles that went on screen in place of a coarser one. A tile is late if its nearest point was closer than band 1.5 in that frame.

| Camera | 80 ms a tile | 200 ms a tile | 500 ms a tile |
| --- | ---: | ---: | ---: |
| The page opens, camera at rest | 8 of 14 late | 8 of 14 | 8 of 14 |
| Zoom in from 6 km to 300 m, the distance halving each second | 0 of 43 | 0 of 42 | 13 of 28 |
| The same zoom four times as fast | 8 of 32 | 15 of 16 | 11 of 11 |
| Pan at 150 m a second, 400 m from the ground | none swapped in view | none | none |
| Pan at 900 m a second | none | none | 14 of 14 |

The moves are as they are now, with tiles [asked for ahead](#asked-for-ahead) and [where the camera will be](#asked-for-where-the-camera-will-be). Before either, when a tile was asked for only once it was on screen, the slow pan was late for 76 of 80 tiles at 80 ms and the fast one for 82 of 87, and that is the table ADR 021 was decided on.

The delay is the one thing assumed. Twenty-four 1 m tiles fetched from GitHub Pages over one open connection took 20 to 170 ms each, 70 ms in the middle, from a data center. That is the 80 ms column with the decode. 200 ms and 500 ms stand for a home connection and a phone, and are guesses. The clock in the bench is counted, not real, so the table is the same on every run. The full results are in `client/bench/results/late-swaps.json`.

Three things follow:

- **An ordinary zoom on a good connection is on time**, as ADR 011 expected: the morphing half of a band is a quarter of the distance wide, and a tile takes less time than that to arrive.
- **Opening the page is always late**, whatever the connection. The camera is at rest where it means to be, and every level but the coarsest arrives after it.
- **A pan was late nearly every time, and not because of the network.** A tile was asked for only once it was on screen, and ground that scrolls in at the edge of a close view is already nearer than band 1.5. Worse, the unloaded tile put its parent back on screen over the three tiles beside it, 20 times in that pan at any speed and delay. Asking for tiles a little before they are on screen cured both for an ordinary pan, and asking for them where the camera will be cured most of it for a fast one. A fast pan with half a second a tile is still late for some.

So late tiles are common, and fetching earlier cannot help the page opening, a fast zoom or a pan faster than its tiles. They are eased in.

**The rule.** Each tile on screen has a number, its **coarseness**: the least number of levels coarser than its own samples it is drawn, however near the camera is. Distance still decides wherever it calls for more than that. At 0, which is where every tile ends up, distance alone decides and the picture is the one described above.

- **A tile that goes on screen in place of a coarser one starts in that tile's shape**: 1 if the tile was its parent, 2 for the tile above that. The part after the point is how far into the next level, as with distance, so 0.5 is halfway between the tile's own shape and its parent's. The frame a late tile arrives in is therefore the frame before.
- **It comes down to 0 in a quarter of a second** (`EASE_MS` in `ease.ts`, 250 ms), at an even pace.
- **A string of late levels is one sharpening.** If the tile being replaced was itself still coming down, what it had left is added. A tile that starts more than one level up comes down faster the higher it is, by the factor e every quarter second, so a page that opens eight levels above what its view needs is sharp 0.77 seconds after its last tile arrives, not two seconds.
- **A coarser tile that goes back on screen** takes what the finer ones had left beyond its own level. That is nothing unless they had only just arrived.
- **Ground that was not on screen a frame ago starts at 0.** It has nothing to keep to.
- **A tile swapped on time starts at 1 as well, and nobody sees it**: all of it is at band 2 or beyond, where distance already draws the parent's shape.

The number is one `f32` in the tile's uniform block. It took the block's 4 bytes of padding, so a tile costs what it did. The shaders use it in the one place that turns a distance into a level, so heights, normals, skirts and missing ground all follow it.

**The page now draws by itself, for a quarter of a second.** A frame used to be drawn only when the camera, the sun or the size changed or a tile arrived. While any tile on screen is above 0 the stream says so (`easing`), and the page asks for the next frame. When the last one reaches 0 the page is idle again.

**The same camera at rest still draws the same picture.** Easing changes how a view is reached and not where it ends. The test lets an ease finish and compares the frame with one from a stream that never eased, bit for bit.

**How much is left.** Three views have their last two levels held back until the camera is at rest, then let in at once. Each frame pair is 768 by 512 pixels, measured as a change of level is above.

| View | Pixels changed clearly in the frame the tiles arrive, eased | Drawn at once | Average change, eased | At once |
| --- | ---: | ---: | ---: | ---: |
| Close, opening angle: 1 m and 2 m tiles over four 4 m tiles | 0.02% | 1.85% | 0.18 steps | 1.59 |
| Low over the ground | 0.02% | 1.40% | 0.15 steps | 1.21 |
| From steeply above: 2 m and 4 m tiles over two 8 m tiles | 0.04% | 6.63% | 0.20 steps | 2.95 |

All three are inside the threshold of an ordinary change of level, 0.1%. Before [slopes on a tile's edge were measured across it](#slopes-across-a-tiles-edge) the second measured 0.11% and the third 0.28%, and the test allowed the third 0.4%: a coarser picture of a tile's normals has fewer rows, two of them are always edges, and from above most of the frame is lit ground. A tile held four or more levels up, which only happens while the page opens, was lit visibly differently from the tile it replaced for the same reason: in one run by hand, with the whole pyramid arriving in one instant, tiles held seven levels up changed 8.7% of the pixels of that view when the next levels replaced them, against 18% drawn at once. That run has not been repeated with the edges measured across.

**What easing does not do.**

- **It does not ease a tile going coarse.** When a coarser tile is put back over finer ones the camera is still close to, the ground goes coarse in one frame. Only the way back is eased. Since tiles are asked for where the camera will be, that happens only where a fast pan starts from rest or outruns six fetches at a time: twice in the bench's pans at 900 m a second, where it was up to 15 times.
- **It has been judged by eye only.** The test browser cannot show the page. On a laptop and a phone, on December 17, 2026, the quarter second looked right ([issue 76](https://github.com/carsonbentley/facet/issues/76)).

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
- Frames of mixed levels match the ray cast in depth and the shading model in color, and with the ground left open, missing ground is sky.
- A tile's counted cost is its 16-bit heights twice over and its normal texture, and the count equals the tiles the renderer has made and not freed.
- A tile the view uses and does not draw loses its heightmap texture after the set number of frames, and its normals after the longer one, and the bytes counted are exactly what is left. When the camera pulls away, the coarse tiles that lost them are on screen in the same frame, and the picture and the depth are those of a stream that has drawn nothing else, byte for byte. Normals are worked out again once for each tile that had lost them, and not at all for a tile that had lost only its heightmap texture. A tile close to being drawn keeps its normals.
- Pulling back to just short of a view, the tiles that view draws are named as close, a worker gives them their normals back, and the bytes counted grow by a normal texture each. In the view itself they are on screen in the same frame with the picture and the depth of a stream that has drawn nothing else, byte for byte, and the page has worked out none. With the workers' part switched off the same frames give the same picture, and the page works out one for each.
- Over the whole range's manifest at both screen sizes, a flight in 10 m steps, a zoom out from 300 m to 80 km at 2% a frame and a full turn at a degree a frame work no normals out on the page, with a worker's answer taken to come three frames late. The same zoom out with no workers works out ten or more, and one at 25% a frame still does some, fewer than with no workers.
- A view given a budget with room for the textures of its drawn tiles and the heights of the rest fits it exactly, with no tile dropped and the same picture.
- With a budget that three spots of the test area fill exactly, a fourth spot pushes out as many tiles as it brings: only tiles of the spot visited longest ago, finest first. The two spots visited since are drawn again with nothing fetched. Back at the first spot the dropped tiles are fetched again and the picture is the first one, byte for byte.
- A view that needs more than its budget is still drawn whole and right, and the tiles it leaves behind are dropped in the next frame.
- Flights over the whole range, 110 km in 500 m steps at the laptop and the phone screen size, never hold more than the device's budget or, where one view needs more than that, more than the view. No view does, on either screen, and the test fails if one comes to. Each flight is flown both resting at each step and moving on after one round of fetches. The whole range's 30,308 tiles are not in the repository, so these flights use its real manifest and made-up ground, with no GPU: selection and the stream cannot tell the difference. Flying back over the same ground fetches tiles again, and flying one way never does. What the worst view of each flight needs is at least a sixth less than it held with textures on every tile. Skimming the ground on the laptop screen with a budget of 256 MB, which no view of that flight fit before, every step stays inside the budget and every drawn tile has its textures.
- A worker decodes a tile of every level to the bits the test's own decoder reads from the file, and the page fetches nothing while it does. The normal texture it sends along is byte for byte the one the page works out for the same tile. Asked for the normals of a tile the page holds, a worker gives back the same bytes again and the page still has the tile's heights. A request given up ends at once, and a pool whose workers did not start refuses.
- For a small plane the normal texture holds the plane's normal at every sample of every level, at the places the layout says, and zero elsewhere. Samples with no data take their neighbors' normal. With a worker script that does not exist, the same tiles come out of the page's own loader.
- A tile given up gets no answer from its worker, which goes on to the next. A tile already given up is never sent.
- A camera that moves on while 1 m tiles are on their way gives up exactly those. Their places go to the new view in the same frame, none is counted as failed, and back at the first view they are fetched a second time and drawn. This runs with no network, so that the tiles can be held back.
- No pixel of sky has ground above and below it. The same views do show such slivers when the skirts are turned off, which the test also checks, so the check is known to see them.
- Every picture is checked against a second copy of the morphing rule, written for the test on the CPU (`test/morph.mjs`): depth against a ray cast of the morphed tiles, and color against the shading model with the normal the rule calls for, rounded to bytes and blended as the texture is, which half the compared pixels match exactly and 95% to within one step.
- Far ground is drawn in the morphed shape: the depth buffer is at least three times closer to a ray cast of the morphed tiles than to one of the tiles as decoded.
- Across four level changes, at 8 m, 4 m and 2 m, the frame before and the frame after differ by less than the written threshold. One of them has the edge of the built area against the sky. Drawn without morphing, the same pairs differ by twenty-five times the threshold or more, so the check is known to see a pop. At each change at most 20 pixels turn from sky to ground or back. With the ground left open, 142 do in the view at the edge of the area, and it fails the threshold.
- Across six more level changes, with the wall that closes the edge of the data filling a seventh of the frame or more, the same threshold holds and at most 20 pixels turn from sky to wall or back: along the north edge from two places, where the edge runs through the middle of the 2 m tile and is the side of the 1 m tiles that replace it, and at each corner of the built area. With the ground left open the first of them fails both. The wall's foot standing straight down, its corners left unjoined, its pieces split along the other diagonal, no vertex on the cells' diagonal, a second ring with no width, or one that does not grow each fail one of the six.
- With a quarter cut out of the test area, four ways, the 2 m tile that holds the inside corner gives way to its three 1 m tiles inside the same threshold, at most 20 pixels by the corner turn from sky to wall or back, no sky shows through the corner, and the lowest thing drawn is at the floor in all but 4 or fewer of the columns that show it. Each cut pyramid is checked to be what a build of the L alone would give: the tiles with nothing left are gone, and the 2 m tile has no data in the quarter and all it had on the two lines that bound it.
- With the camera 300 m from such a corner, looking down into it, and only 4 m tiles arrived, the 1 m tiles arrive with the surface by the corner where it was, to within 3 m at every pixel. Told nothing of the ground past their corners, they leave it off at 457 and at 499 pixels for the two quarters that need telling, and at none for the other two, which the test also checks. Reading nothing past a corner in the shader, the stream never telling, the heights read the wrong way out, the two corners swapped, or the row they are read on moved by one each fail it.
- A made-up tile is told the samples of the tile across its corner as they are, the line between two samples of a coarser tile where that one has none, and nothing where there is no ground or no tile.
- Seen from low down outside the built area, from two sides, the lowest thing drawn in every column of the picture is at the floor. With the ground left open, in no column is it. The pixels that differ between the two pictures are all the one wall color, and no wall goes below the floor.
- After each of those changes, the pixels on the new tiles' edges differ from the frame before by less than a step on average. With edge normals left one-sided they differ by three steps or more, so the check is known to see the line.
- A tile drawn alone and the four finer tiles under it drawn alone, from where selection may draw either, differ by less than the same threshold: 0.004% to 0.04% of the pixels at 2 m against 1 m and 4 m against 2 m. Drawn from their own samples they differ by 1% to 5%. Along the middle of the coarse tile, where the four fine tiles meet, there is no line, and there is one with edge normals left one-sided.
- Made-up rough ground cut into four small tiles: a tile's normals, mended with the tiles beside it, are those of the ground worked out as one piece, at every sample of every level. On its own it differs along the shared edges and nowhere else. With only the tile above it to go by, every level but its own is mended, and its own level when the neighbors come. A corner keeps what one edge gave it when the other is mended after the first neighbor has gone, and an edge with a hole is written around the hole.
- A view of mixed levels is mended one tile a frame when given no time, says so until it is done, and then draws the same picture, bit for bit, as when it is mended at once, and as when its tiles arrive a level at a time. Every edge between two drawn tiles is measured across at the level drawn there or finer. Coarse tiles that lost their normals while the camera was close are mended again in the frame they return.
- Along every edge between drawn tiles of different levels, the morphed fine edge lies on its coarser neighbor's ground to within a fortieth of a cell.
- Tiles let in two levels late, with the camera at rest, are held as many levels up as the tile they replaced was above them, and the frame they arrive in differs from the frame before by less than the threshold of a change of level. Drawn at once the same frames differ by fourteen times the threshold or more. Half an ease later every tile is where the test's own copy of the curve puts it, and once the ease is over the frame is the one a stream that never eased draws, bit for bit.
- A tile held coarser is drawn in that shape: the depth buffer matches a ray cast of the tiles morphed by the test's copy of the rule with the same number, and is at least three times farther from the ground the view comes to rest on. The app's curve matches the test's copy, never rises, never steps by more than a tenth of a level in 25 ms at its even pace, and ends after one ease from one level up and after 3.1 from eight.
- A coarser tile put back over finer ones in the same instant takes what they had left beyond its own level, and the first tile of a visit starts at 0.
- A view asks for the tiles just off screen as well: the same tiles are drawn as without them, none of the extra ones is drawn, each is in use, and among the tiles started from one frame's list the ones the view needs come first. Fetched in the other order, the test fails.
- A 4.5 km pan at 150 m a second, with every tile 80 ms and then 200 ms on its way, puts no coarser tile back over finer ones, brings no finer tile on screen late and gives no tile up. It is flown three ways: looking north, turned 45 degrees and looking along the ground. The same pan with tiles asked for only once on screen puts a coarser tile back ten times or more. The turned pan fails without the wider test for off screen, and the low one fails if a tile with no child on screen is drawn.
- A 4.5 km pan at 900 m a second puts no coarser tile back at 200 ms or at 500 ms a tile, brings fewer than half as many tiles on screen late as with no lead and gives up fewer than a quarter as many. Back the other way at 80 ms it puts back one at most, in its first frames, and turned 45 degrees at 200 ms none. With no lead each of the three puts back eight or more.
- For six views, each with the move its camera is about to make, the lead leaves the drawn tiles as they are, and every tile drawn once the camera has moved was asked about before it did. Without the lead some were not. With the distance taken from where the camera is, or with nothing asked for under a drawn tile, the two zooms fail.
- A camera turning about a spot fetches and draws exactly what it does with no lead.
- The flight that asks for the most on its way, over the whole range's manifest at both screen sizes, has 20 or more tiles in use beyond the same flight with no lead, needs no more than the budget and fetches less than twice as much. With the lead never shortened, or cut off at once and given back at once, the test fails.
- Of 20,000 made-up boxes around made-up cameras, none that is taken to be off screen has a point in view, with and without the margin, and fewer than 1% are neither. With the corner rays pointing the wrong way nearly every box in view is ruled out, so the check is known to see a hole. The same holds with each camera on a made-up way, where a box counts as in view if any of nine places along the way has a point of it in view.

`client/test/render.test.mjs` draws one 1 m tile of the same pyramid on its own, for the checks that need a single piece of ground: depth against the ray cast from close up, color against the shading model under two suns, and the slope on a tile's edge.

Each check was made to fail once by breaking the line it guards.

## Not built yet

These remain in M3:

- **Whole frame times on a real GPU.** The frame-time budget is checked for the page's thread only. On a laptop GPU and a phone the page was checked by eye on December 17, 2026 and looked right ([issue 76](https://github.com/carsonbentley/facet/issues/76)). No frame was timed there, and the page has no frame-time readout yet.
