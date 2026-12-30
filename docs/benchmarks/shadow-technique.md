# Benchmark: how the ground shades the ground

A ridge between the sun and a slope puts the slope in shade. There are two usual ways to draw that: look the skyline up in a map made beforehand, or draw the ground again as the sun sees it. This page is the measurement behind the choice. The decision it led to is [ADR 015](../adr/015-shadows-from-horizon-maps.md).

- **Measured on:** 2026-12-30
- **Data:** the Alta test area, the 81 tiles at full detail that are served with the page: 4,609 by 4,609 samples 1 m apart, 21 square kilometers of upper Little Cottonwood Canyon, from 2,447 m to 3,393 m
- **Day:** 21 December 2026, the shortest day, when shadows are longest. Four times, in mountain standard time: 09:00, 10:30, 12:30 (the sun is highest at 12:25) and 15:30
- **Script:** [`pipeline/bench/bench_shadow.py`](../../pipeline/bench/bench_shadow.py)
- **Full tables:** [every configuration](../../pipeline/bench/results/shadow.md), written by the script

## The short version

1. **Most of the canyon is in shade on a December morning, and some of it from far away.** At 09:00, 62% of the area is shaded by other ground. 15% of that shade is cast from more than 512 m away, which is another tile at full detail, and the farthest is cast from 2.5 km.
2. **Both ways are accurate enough.** A horizon map of 23 directions with places 16 m apart puts a shadow's edge 2.0 to 2.6 m from the true one on average. A shadow map with texels of 2.25 m puts it 1.8 to 2.3 m out. Accuracy does not decide between them.
3. **For a horizon map, directions matter more than places.** Going from 12 directions to 23 improves the worst time of day more than halving the distance between places does, and costs half as many bytes as that would.
4. **A horizon map for the whole range is about 0.45 GB,** if the finest places are 16 m apart. At 8 m it is 1.5 GB and at 4 m it is 5 GB, more than the terrain.
5. **A shadow map has costs this page can count but not time.** It draws every triangle of the view again each time the sun or the tiles change, and it can only be cast by ground the page holds. No real graphics card was at hand, so nothing here is a frame time.
6. **Made by the page, a horizon map is as good, and slow.** Knowing the ground beyond its own tile only coarsely costs nothing that shows. Working one tile's map out takes about two seconds of one processor.
7. **Hours of sun fall out of the horizon map,** 16 minutes off on average over the day. They vary by hours inside 500 m, so a grid that coarse says little about one ski run.

## The slow way

Everything is compared with shadows worked out the slow way. From each of the 21 million samples, walk toward the sun over the 1 m heights, a meter at a time, with the ray rising as the sun's height says. If the ground stands more than 2 cm above the ray, the sample is in shade. The walk ends when the ray is above the highest ground in the area or leaves it. The sun is the one over the middle of the area, with its bearing turned onto the grid ([the sun](../architecture/renderer/sun.md)).

| Time | Sun's bearing on the grid | Sun's height | Ground in shade | Shade cast from over 64 m | over 512 m | over 1,024 m | Farthest |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 09:00 | 133.8 | 10.3 | 61.7% | 29.4% | 14.8% | 6.8% | 2,212 m |
| 10:30 | 152.3 | 20.7 | 41.6% | 26.8% | 6.8% | 1.8% | 1,865 m |
| 12:30 | 181.7 | 26.0 | 26.0% | 22.5% | 1.4% | 0.0% | 1,016 m |
| 15:30 | 223.3 | 12.9 | 65.2% | 26.5% | 9.8% | 5.1% | 2,514 m |

"Cast from" is the distance to the nearest ground that blocks the sun. Most shade is a slope's own: seven tenths of it or more is cast from within 64 m, by the hill the sample stands on. The rest is what a renderer has to go and find. A tile at full detail is 512 m wide, so at 09:00 a seventh of the shade on screen is cast by a different tile, which may be behind the camera.

This is the truth for the test area only. Ground outside its 4.6 km casts shadows into it that no method here sees, so the real canyon is a little darker than this at the edges. All the methods are judged against the same ground.

**Two numbers judge a method.** The share of ground it lights wrong, and how far the shadow's edge is from the true edge on average: the area lit wrong divided by the length of the true edge. The second is the one to read. The first depends on how much edge there is, and rough ground lit from low has a great deal: at 09:00 there are about 200 km of shadow edge in 21 square kilometers.

## Horizon maps

A horizon map holds, for a grid of places, the height of the skyline in a set of directions. The bake walks from each place toward each direction over the 1 m heights, a meter at a time for the first 64 m and then in steps of one sixty-fourth of the distance so far, and keeps the steepest line of sight. Each skyline is rounded to one byte, a step of 75/255 of a degree. To use it, the skyline at a sample is blended from the four places around it and between the two directions either side of the sun, as a shader would, and the sample is in shade when that is above the sun.

**Only the directions the sun can be in.** Through all of 2026 and at all four corners of the box, the sun's bearing on the grid stays between 57.7 and 303.2 degrees while it is up, and its height under 73.1 degrees. The finest set measured is 45 directions 5.625 degrees apart from 56.25 to 303.75 degrees, and the coarser sets are every second, fourth and eighth of those.

How far the shadow's edge is out, in meters. The four numbers are the four times of day.

| Directions | Places 4 m apart | 8 m | 16 m | 32 m |
| --- | --- | --- | --- | --- |
| 45, 5.6 degrees apart | 1.1, 0.8, 0.8, 1.1 | 1.6, 1.4, 1.3, 1.6 | 2.5, 2.1, 1.9, 2.4 | 3.8, 3.1, 2.9, 3.6 |
| **23, 11.25 degrees apart** | 1.2, 1.5, 0.9, 1.1 | 1.7, 1.9, 1.3, 1.7 | **2.6, 2.6, 2.0, 2.5** | 3.9, 3.5, 2.9, 3.7 |
| 12, 22.5 degrees apart | 2.9, 2.0, 1.4, 2.1 | 3.4, 2.4, 1.8, 2.6 | 4.1, 3.0, 2.4, 3.3 | 5.3, 3.9, 3.2, 4.5 |
| 6, 45 degrees apart | 4.3, 2.5, 1.9, 4.2 | 4.6, 2.8, 2.2, 4.5 | 5.3, 3.4, 2.7, 5.1 | 6.3, 4.3, 3.5, 6.1 |

- **Places.** Halving the distance between places takes about a third off the error, and costs four times the bytes.
- **Directions.** With 12 directions the sun can stand 11 degrees from the nearest one stored. A hill's own slope looks much the same 11 degrees round, but the skyline of a ridge a kilometer off does not, and at 09:00 the sun's bearing of 134 degrees is midway between two of the twelve. 23 directions take that from 4.1 m to 2.6 m at 16 m. Going on to 45 gains a tenth of a meter at three of the four times and half a meter at the other.
- **The byte.** The finest map with its skylines not rounded at all puts the edge 0.7, 0.5, 0.5, 0.7 m out at the four times, and rounded to bytes 0.7, 0.5, 0.5, 0.7 m. A byte is enough.
- **Part of the error is not the map's.** The slow way knows the ground to a meter, and its shadow follows every bump of it. A map with places 16 m apart smooths that edge, and the page will draw it soft in any case, over the width of the sun.

### How big

A file for a terrain tile, with 129 places a side (every fourth sample of the tile), in bytes. The average over the whole tiles of the test area at each level: 81 at level 0, 16 at level 1, 4 at level 2 and 1 at level 3.

| Tile level | Places apart | 12 directions, raw | packed | 23 directions, raw | packed |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 4 m | 199,692 | 81,407 | 382,743 | 155,271 |
| 1 | 8 m | 199,692 | 97,731 | 382,743 | 186,502 |
| 2 | 16 m | 199,692 | 115,345 | 382,743 | 220,034 |
| 3 | 32 m | 199,692 | 133,750 | 382,743 | 255,785 |

"Packed" is each direction's grid predicted from three neighbours as a terrain tile is ([ADR 010](../adr/010-tile-addressing-and-encoding.md)), then brotli. It is 5 to 8% smaller than brotli alone. Skylines pack worse than heights, to about half, and worse the coarser the places: a skyline is set by whichever ridge happens to be highest in that direction, and jumps when another takes over.

For the whole range, with the tile counts of the published terrain (22,654 at level 0, 5,687 at level 1, 1,464 at level 2, 503 above) and the level 3 figure taken for every coarser level:

| Tiles that get a file | Finest places | Files | 23 directions |
| --- | ---: | ---: | ---: |
| Every tile | 4 m | 30,308 | 5.03 GB |
| Level 1 and up | 8 m | 7,654 | 1.51 GB |
| **Level 2 and up** | **16 m** | **1,967** | **0.45 GB** |

The terrain itself is 3.30 GB, and the bucket's cap is 8 GB with room kept for a second copy of the terrain while a new version replaces an old one. Only the last row fits beside that. The figures for levels 2 and 3 rest on five tiles of steep ground, so they are an estimate, likely on the high side for the valley floors.

On the graphics card 23 skylines of a byte are six layers of four bytes: 0.38 MB for a map of 129 places a side.

### How long to make

Making the finest map, 45 directions at 5.3 million places 2 m apart, took 257 s on four processors: 1.1 microseconds for one direction at one place. The range's 1,967 files hold 32.7 million places, so 753 million walks, about a quarter of an hour at that rate. The walks will be longer over the whole range than in 4.6 km, but they lengthen slowly, because the step grows with the distance.

### Made by the page

The page could make the same map in a worker, from the tiles it holds. The test takes the worst case: a tile at level 2, with 4 m between samples, knows its own ground, and knows everything beyond its own edges only at 16 m or 32 m, as if no neighbour were loaded and only coarser tiles above it were. Twelve directions, places 16 m apart.

| Ground beyond the tile known at | Edge is out by | Made from all the ground, for comparison |
| --- | --- | --- |
| 16 m | 3.9, 3.0, 2.4, 3.2 | 4.1, 3.0, 2.4, 3.3 |
| 32 m | 3.9, 3.0, 2.5, 3.5 | 4.1, 3.0, 2.4, 3.3 |

It is no worse. Far ground only has to be right to a fraction of a degree as seen from the place, and coarse heights are. What it costs is time: 0.25 s on four processors for one tile's twelve directions, so about 2 s of one processor for 23. That is compiled code, and JavaScript in a worker would not be faster. Working out a tile's normals takes 3 ms.

## Shadow maps

A shadow map is the ground drawn as the sun sees it, with no perspective, into a picture that keeps for each texel the depth nearest the sun. A sample is in shade when the picture holds something nearer the sun than the sample is, by more than a margin. The margin is what keeps a slope from shading itself where the light grazes it: here it grows with how steeply the light grazes, as a renderer's slope-scaled bias does, and the best of three sizes is taken for every cell of the table, which flatters the method a little. A sample that faces away from the sun is shaded without looking.

The picture covers the whole test area. A texel of 1.125 m makes it about 5,800 by 1,900 texels at 09:00, and one of 2.25 m about 2,900 by 930: roughly what one 2,048-texel picture stretched over the area would give.

How far the shadow's edge is out, in meters, at the four times of day.

| Texel | Ground drawn from 1 m samples | Ground drawn from 8 m samples |
| ---: | --- | --- |
| 1.125 m | 1.6, 1.4, 1.3, 1.4 | 1.9, 1.7, 1.6, 1.7 |
| 2.25 m | 2.3, 2.1, 1.8, 2.0 | 2.4, 2.2, 2.0, 2.2 |
| 4.5 m | 3.2, 2.9, 2.6, 2.9 | 3.2, 3.0, 2.8, 3.0 |
| 9 m | 4.5, 4.3, 3.8, 4.2 | 4.6, 4.4, 3.9, 4.4 |

- **A fine shadow map over a small area is as sharp as the finest horizon map.** At 1.125 m it matches a horizon map with places 4 to 8 m apart.
- **It gets coarser as the view gets wider.** The page opens on a view 9 km from its target and can pull back to the whole range, 131 km. Cascades, several pictures at growing sizes, keep the near ground fine, and each is one more drawing of the ground.
- **Coarse ground costs little.** Drawing the ground that casts from every eighth sample, as the page does for distant tiles, adds a few tenths of a meter.

**What it costs to draw, counted.** The page draws two triangles for every cell of a tile: 524,288 a tile. The fullest view the budget test found draws 116 tiles on a laptop screen, 61 million triangles. A shadow map draws the tiles that could cast into the view the same way, once for each cascade, each time the sun moves or the set of tiles changes. Dragging the time slider moves the sun at every step, and a pan changes the tiles every few frames. A picture of 2,048 by 2,048 depths is 16 MB, so three are 48 MB, beside a phone's 256 MB for everything.

**What it cannot see.** The page holds the tiles of its view and a ring a quarter wider. The shade cast from more than a tile away, 15% of it at 09:00, comes from ground that is often not on screen, and a shadow map needs that ground loaded and drawn. Choosing, fetching and budgeting tiles would all have to learn about the sun.

**Not timed.** The test machines draw with software, and a frame time from them says nothing about a graphics card. A horizon map's cost in a frame is two reads of a filtered texture at each pixel and no extra drawing. Neither has been timed on real hardware.

## Hours of sun

The powder score wants to know how long a slope was in the sun. With a horizon map that is a sum: step through the day, and count the steps at which the sun is above the place's skyline.

Measured at 333,000 places 8 m apart, every 5 minutes through the 110 steps of daylight on 21 December, against the slow way at the same places and moments. The area gets 4.6 hours of sun on average that day, and 15% of it gets none at all.

| Horizon map | Mean error | 95th percentile |
| --- | ---: | ---: |
| 12 directions, a place at every spot counted | 7.8 min | 25 min |
| 23 directions, a place at every spot counted | 4.3 min | 15 min |
| 12 directions, places 16 m apart | 18.3 min | 75 min |
| **23 directions, places 16 m apart** | **15.8 min** | 75 min |
| 23 directions, places 32 m apart | 25.3 min | 120 min |

The slow way took 149 s for the day. Looking the day up in the map of 23 directions at 16 m took 0.18 s.

The first two rows are maps with places 8 m apart or finer: the hours were counted at spots 8 m apart, and each of those is a place of such a map. Where the map's places are 16 m apart, three spots in four lie between places and take a blend of the skylines around them, and that blend is where most of the error comes from. A job that wants hours at its own places can walk for exactly those places and get the first rows.

A step of 5 minutes makes every count a multiple of 5, so the errors cannot be finer than that. Ground the sun only grazes is where the two disagree: a few centimeters of roughness decide whether a north-facing slope is lit at noon, and the slow way sees roughness the map smooths.

**One number for 500 m says little.** The conditions grid has a sample every 500 m ([ADR 028](../adr/028-conditions-snapshot-format.md)). The test area holds 81 cells of that size. Inside one cell the hours of sun differ from place to place by 1.8 hours (the standard deviation, averaged over the cells), and by 7.6 hours from the least sunny place to the sunniest. The place at a cell's middle is 1.4 hours from the cell's mean. A cell that holds a ridge holds a face with no sun and a face with seven hours of it. Whatever the hours-of-sun job publishes ([issue 161](https://github.com/carsonbentley/facet/issues/161)), a run's sun has to be read at the run.

## What this does not measure

- **A graphics card.** See above.
- **Other days.** 21 December is the hardest day for length of shadow. In June the sun is higher and rises and sets far to the north, at bearings where the coarse direction sets have fewer neighbours.
- **The whole range.** The test area is steep and high. The sizes and times are scaled up from it.
- **Ground outside the area,** and trees. The lidar heights are bare ground.
