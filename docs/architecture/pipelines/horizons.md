# Horizon files: the skyline around every place

The step of the pipeline that makes shadows possible. For a grid of places on every terrain tile it works out how high the skyline stands in each direction the sun can be in, and publishes that as one small file a tile. The page will look the shade up in these files, and the scoring job will sum them into hours of sun. Why shadows are done this way and not by drawing the ground a second time is [ADR 015](../../adr/015-shadows-from-horizon-maps.md).

- **Code:** [`pipeline/horizons/`](../../../pipeline/horizons/README.md)
- **Published by:** the "Publish horizons" workflow, [`.github/workflows/publish-horizons.yml`](../../../.github/workflows/publish-horizons.yml), started by hand
- **First bake:** `wasatch-2-1`, baked on 2026-12-31 from terrain `wasatch-2`. Its [manifest and report](../../../pipeline/horizons/results/wasatch-2-1/manifest.json) are in the repository
- **The page's part:** [issue 159](https://github.com/carsonbentley/facet/issues/159), which reads these files and draws the shade

## In short

- **1,967 files, 0.28 GB,** for the whole range: one for every terrain tile from level 2 up. ADR 015 estimated 0.45 GB from five tiles of steep ground.
- **530 million skylines walked in 13.5 minutes** on four processors. The whole bake, reading the terrain and compressing the files included, took 23 minutes.
- **The bake reads the terrain's 4 m level, not its 1 m level.** That was measured first. It puts a shadow's edge a little closer to the true one, and it reads 1,464 terrain tiles where the 1 m level would be 22,654.
- **Each file is 23 directions at 129 places a side, one byte each,** packed so that it compresses to 37% of its size on average.
- **Nothing in the terrain's own files changes.** Horizons sit in a folder of their own, `horizons/<version>/`, with their own manifest.

## What a file holds

A terrain tile has 513 samples a side ([the pyramid](terrain-pyramid.md)). Its horizon file has a place at every fourth sample: 129 a side. For a level 2 tile, whose samples are 4 m apart, the places are 16 m apart. At each place the file has 23 numbers: how many degrees above level the skyline stands toward each of 23 directions, 11.25 degrees apart, from a bearing of 56.25 degrees on the grid round through south to 303.75. The sun is never outside those bearings here while it is up, so the northern third of the circle is left out. A number is one byte, in steps of 75/255 of a degree: 0 is a level skyline or one below level, and 255 is 75 degrees or more. All of that is ADR 015's.

A place is in shade when the sun is lower than the skyline in the sun's direction. That is the whole use of the file.

**Tiles of every level from 2 up have a file,** at the same level, column and row as the terrain tile. A level 3 tile's places are 32 m apart, a level 4 tile's 64 m, and so on. They are not walked again. A coarse tile's places are every second place of the tiles under it, so the bake walks once from every place 16 m apart and cuts all seven levels from that. A coarse tile and the fine tiles under it then say the same thing about a place they share, as the terrain tiles do about a height, and two tiles side by side share the places on their common edge.

**Tiles of levels 0 and 1 have none.** They read the part of their level 2 tile's file that lies over them. Files for level 1 as well would be four times as many places again, which ADR 015 left out to keep the bucket under its cap.

**A place with no ground gets a level skyline.** So does every place of a coarse tile that lies beyond the built range.

### The bytes

A file is a 20-byte header and then one byte for each direction at each place: 382,763 bytes for the published tiles, before compression.

| Bytes | What |
| --- | --- |
| 0 to 3 | The letters `FHZ1` |
| 4 to 5 | Places a side, a whole number, low byte first: 129 |
| 6 | Directions: 23 |
| 7 | Zero |
| 8 to 11 | The first direction in degrees clockwise from grid north, as a 32-bit float: 56.25 |
| 12 to 15 | Degrees from one direction to the next: 11.25 |
| 16 to 19 | Degrees of skyline for each stored unit: 0.2941 |

The bytes come a direction at a time. Inside a direction they run as a terrain tile's do: rows from north to south, each row from west to east.

**Packing.** A skyline changes slowly from one place to the next, and from one direction to the next. So each byte is stored as its difference from the place to its west, and that difference as its difference from the same one in the direction before. What is left is mostly near zero, wraps at 256, and has its sign folded so that small numbers of either sign are small bytes. The reader undoes it with two running sums. Then the file is compressed with brotli at its highest setting, and the storage host serves it with `Content-Encoding: br`, as it does terrain tiles.

Six ways of laying the bytes out were measured on the four level 2 tiles of the Alta test area before one was chosen. Sizes are for one file, after brotli:

| Packing | Bytes | Share of the 382,743 bytes of skylines |
| --- | ---: | ---: |
| None | 228,000 | 59.6% |
| None, with the 23 directions of a place together | 252,389 | 65.9% |
| Difference from three neighbors, as a terrain tile is packed | 206,776 | 54.0% |
| Difference from the place to the west | 203,150 | 53.1% |
| Difference from the direction before | 203,666 | 53.2% |
| **From the west, then from the direction before** | **183,334** | **47.9%** |

The one chosen is a fifth smaller than no packing, and a tenth smaller than the terrain's own packing, which ADR 015's estimate assumed. Horizon bytes pack worse than heights do: a ridge's shadow line is a real jump in the skyline, and there are many of them.

### The manifest

`horizons/<version>/manifest.json` says which terrain the skylines were walked over, with that terrain's hash, and repeats what a file's header says: places a side, directions, the first bearing, the step between bearings and the step of a byte. It lists how many files each level has and their bytes, and one hash over every file. It does not list the tiles. The terrain's manifest already does, and every tile it lists from level 2 up has a file here. It holds no clock time, so two bakes of one terrain write the same manifest, and the hash is how a later bake proves it made the same files.

## How a skyline is found

From a place, the bake walks toward a direction and keeps the steepest line of sight to any ground on the way. It steps a meter at a time for the first 64 m and then by one sixty-fourth of the distance walked so far, so a ridge 4 km off is sampled every 64 m. At each step the ground's height is blended from the four samples around it. The walk ends when it leaves the built ground, or as soon as no ground in the range could stand above the line of sight it already has: from a place at 2,000 m with a skyline of 20 degrees, nothing more than 4.3 km away can matter, because the highest ground in the box is 3,582 m. Holes in the ground are stepped over.

That is the walk [the measurement behind ADR 015](../../benchmarks/shadow-technique.md) used. Two things are different here, and both were measured on the same Alta test area against the same slow, exact shadows before the whole range was baked.

**The walk reads the 4 m level.** ADR 015 expected the bake to walk the 1 m heights. Read through the tile Worker that is 22,654 tiles and 2.2 GB for level 0 alone, a quarter of a day's free requests, for a bake that holds a few cells of the range in memory at a time. The 4 m level is 1,464 tiles and 185 MB, and the whole range at 4 m fits in memory as one grid of 1.5 GB. So the question was what the coarser ground costs in accuracy. It costs nothing:

| The walk reads | 09:00 | 10:30 | 12:30 | 15:30 |
| --- | ---: | ---: | ---: | ---: |
| The 1 m level all the way, as the measurement did | 2.58 | 2.60 | 1.96 | 2.48 |
| 1 m near the place, coarser levels further out | 2.60 | 2.59 | 1.96 | 2.50 |
| 2 m near the place, coarser further out | 2.51 | 2.54 | 1.90 | 2.43 |
| **4 m near the place, coarser further out** | **2.38** | **2.50** | **1.87** | **2.35** |
| 8 m near the place, coarser further out | 2.35 | 2.57 | 2.01 | 2.40 |

Each number is how far a shadow's edge is from the true one, in meters, on average, at that time on 21 December, for files of 23 directions at places 16 m apart. The 4 m walk is the best row or within 3 cm of it at every hour. The reason is that the places are 16 m apart. Walked over 1 m ground, a place's skyline is set by the boulder or the hollow right beside it, and the file then spreads that over 16 m. Ground at 4 m has the boulder taken out already.

**Further out, the walk reads coarser levels.** Once its steps are 8 m long, 512 m from the place, it reads the 8 m level, then the 16 m level from 1 km, 32 m from 2 km and 64 m from 4 km. A coarse level is every second sample of the one below with nothing averaged, so its samples are true heights, and the walk was only looking at the ground every so many meters by then. The table's second row against its first is what that costs: 2 cm. It makes the far part of a walk read from grids small enough to stay in the processor's cache.

## The whole range

`bake.py` reads level 2 of the published terrain into one grid, 12,289 by 31,233 samples, walks from each of the 24.0 million places 16 m apart, and cuts and writes the files. Run on 2026-12-31 on a machine with four processors:

| | |
| --- | ---: |
| Terrain tiles read, through the tile Worker | 1,464 |
| Places | 23,997,057 |
| Places on ground | 23,062,746 |
| Skylines walked | 530,443,158 |
| Reading the terrain | 97 s |
| Walking | 811 s, 1.53 microseconds a skyline |
| Packing, compressing and reading back | 489 s |
| Files | 1,967 |
| Size | 279,647,106 bytes |

| Level | Places apart | Files | Size | A file on average |
| ---: | ---: | ---: | ---: | ---: |
| 2 | 16 m | 1,464 | 197.8 MB | 135 kB |
| 3 | 32 m | 372 | 58.5 MB | 157 kB |
| 4 | 64 m | 96 | 16.9 MB | 176 kB |
| 5 | 128 m | 24 | 4.7 MB | 196 kB |
| 6 | 256 m | 8 | 1.3 MB | 161 kB |
| 7 | 512 m | 2 | 0.3 MB | 169 kB |
| 8 | 1,024 m | 1 | 0.1 MB | 90 kB |
| All | | 1,967 | 279.6 MB | 142 kB |

- **Against the estimate.** ADR 015 put the range at about 0.45 GB, from five tiles of the steepest ground in the box and the terrain's packing. The real figure is 0.28 GB: 38% under. A level 2 file averages 135 kB over the whole range, where the four of the test area average 183 kB: most of the range is gentler ground than upper Little Cottonwood Canyon, and gentle ground has low, smooth skylines that pack well. The packing chosen here is also a tenth smaller than the one the estimate assumed. Coarser levels pack worse, up to 196 kB a file at level 5, because places further apart have less in common.
- **Against the time.** ADR 015 expected a quarter of an hour of walking at 1.1 microseconds a skyline, for 753 million skylines. Cutting the coarse levels from the fine one leaves 530 million to walk, and each took 1.53 microseconds: walks here are longer than in the 4.6 km test area, because from a valley floor a walk can go on for tens of kilometers before it is sure nothing higher is ahead.
- **What the skylines look like.** 8.6% of them are level: nothing stands above the place in that direction. The average skyline is 10.6 degrees up. About one in ten thousand is at the most a byte holds, 75 degrees or more: a place at the foot of a cliff.
- **Every file is read back.** After a file is written the bake reads it from disk, undoes the compression and the packing, and compares it with what it meant to write.
- **Same bytes every time.** The walk has no randomness in it and the manifest no clock, so a second bake of the same terrain gives the same hash. A test bakes a small range twice and compares.

## Publishing, and the free plan

The workflow bakes and then uploads through [`publish.py`](../../../pipeline/publish/publish.py), the only way anything is written to the bucket ([the free-tier budget](free-tier-budget.md)). Worked out before the first upload, from the bake above and the bucket as the upload guard last counted it on 2026-12-31:

| | Now | The upload adds | After | Cap |
| --- | ---: | ---: | ---: | ---: |
| Storage | 3.32 GB | 0.28 GB | 3.60 GB | 8 GB |
| Write operations in 31 days | about 35,000 | about 4,000 | about 39,000 | 500,000 |
| Requests to the tile Worker that day | | 1,464 for the bake's reading | | 100,000 |

The folder `horizons/` has a ceiling of its own, 1,000 MB and 5,000 files, which the guard checks with its other caps. That is room for two bakes, so a new one can go up beside the one the page is reading. With two copies of the terrain, two bakes of horizons and the conditions folder at its own ceiling, the bucket would hold 7.7 GB, under the cap of 8.

The tile Worker serves the folder as it serves terrain: `/horizons/<version>/…`, read only, no query strings, kept by browsers for a year, because a published file never changes.

A visit that switches the light to the real sun will ask for one horizon file for each level 2 tile in view and each coarser tile, on top of the terrain tiles it already asked for. How many that is in the fullest view, and what it does to the phone's memory, is measured in issue 159.

## How it is tested

All in CI, in plain Python on small made-up ground, and each check was proven by breaking the code it guards:

- **The walk against arithmetic.** A tableland 60 m high over everything east of a line. From 40, 100 and 300 m west of it the skyline due east has to be the angle whose tangent is 60 over the distance. Looking at a slant it is further off and so lower, by the cosine. With its back to the cliff a place sees a level skyline, and from the top of the tableland nothing stands above level. A second tableland to the south checks that south is south.
- **The walk's shortcuts.** Stopping early finds the same skylines as walking to the edge. A strip of missing ground between the place and the cliff does not end the walk. Two levels that disagree show that the coarse one is read from 512 m and not before.
- **The file.** Any bytes come back as they went in, including ones whose differences wrap. One small file is worked by hand from the text of the format and compared byte for byte. A file cut short, or of another kind, is refused.
- **The whole bake,** on a made-up pyramid of small tiles: every tile from level 2 up gets a file, neighbors share the places on their edge, a coarse tile holds every second place of the tiles under it, a place west of the cliff has it on its eastern skyline at the right height, and two bakes give the same hash.
- **The Worker** serves a horizon file with the headers the upload set, from the cache the second time, and opening the folder opened nothing else.

The real bake is checked by its own read-back, and against the test area: the nine level 2 tiles of Alta baked by this code score 2.38, 2.50, 1.88 and 2.35 m against the slow way, the fourth row of the table above.

## What is not done here

- **The page does not read them yet.** That is issue 159: fetch a tile's file when the light is the real sun, put it in a texture, and compare the sun with the skyline in the shader.
- **A second reader of the format.** The terrain tile has a decoder written separately in JavaScript from the text of its ADR, so the pipeline's encoder and decoder cannot share a mistake unnoticed. The page's reader in issue 159 is that for this file, written from the table above.
- **Ground exactly on the outer edge of the built range, looking exactly along the edge,** reads no ground and gets a level skyline. It is one row of places at the box's border, where no ground beyond the box casts a shadow either.
- **Hours of sun.** The sum of these lookups over a day is [issue 161](https://github.com/carsonbentley/facet/issues/161).
- **Nothing here has been drawn.** The files have been scored against exact shadows as numbers. Whether 16 m shows on the page is for issue 159 and the photograph of [issue 160](https://github.com/carsonbentley/facet/issues/160).
