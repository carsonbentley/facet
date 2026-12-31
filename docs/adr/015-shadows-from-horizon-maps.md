# ADR 015: How the ground shades the ground

- **Status:** Accepted
- **Date:** 2026-12-30
- **Needed by:** M7

## Context

The page can light the terrain from where the sun really stands at a date and a time ([the sun](../architecture/renderer/sun.md)). A slope that faces the sun is lit, and one that faces away is dark. What is missing is the ridge in between: at nine on a December morning 62% of the Alta test area is in the shade of other ground, and the page draws most of it in full sun. M7 asks for those shadows, and for the hours of sun each slope gets in a day, which the powder score of M8 reads.

The forces:

- **The sun moves and the ground does not.** The time slider steps through a day in five-minute steps, and somebody dragging it looks at dozens of suns in a few seconds over ground that has not changed.
- **A shadow comes from far away.** On that December morning 15% of the shaded ground is shaded by ground more than 512 m away, the width of a tile at full detail, and 7% from more than a kilometer. The farthest that day was 2.5 km. The page holds the tiles of its own view and a ring just beyond it ([streaming](../architecture/renderer/streaming.md)), not the ridge behind the camera.
- **The page already draws a great deal.** A tile is 524,288 triangles, and the fullest view measured draws 116 of them: 61 million triangles a frame.
- **Two readers want the same answer.** The page wants shade at a pixel at one moment. The scoring job wants the hours of sun over a day, and runs in the pipeline, where there is no graphics card. If they work it out differently, the map can show a run in shade while its score counts it sunny.
- **The free plan.** The bucket is capped at 8 GB and already holds 3.3 GB of terrain, and every file the page fetches is one of 100,000 requests a day ([the free-tier budget](../architecture/pipelines/free-tier-budget.md)).
- **A phone has 256 MB for tiles** and its fullest view needs 175 MB of them.

Each option was [measured on the Alta test area](../benchmarks/shadow-technique.md) against shadows worked out the slow way: from each of 21 million samples 1 m apart, walk toward the sun a meter at a time and see whether the ground rises above the ray. The numbers below are from that page.

## Options considered

1. **Horizon maps made by the pipeline.** For a grid of places, how high the skyline stands in a set of directions, worked out once from all the ground and published as files. A place is in shade when the sun is lower than its skyline in the sun's direction. Any time of day is then a lookup, and a day's hours of sun are a sum of lookups. It costs storage, one more file to fetch for some tiles, and a bake that has to be run again when the terrain changes.
2. **Horizon maps made by the page.** The same lookup, but each tile's map is worked out in a worker from the tiles the page holds, as [normals are](020-normals-for-lighting.md). Nothing is stored or fetched. It was as accurate as the pipeline's in the measurement, even with every other tile known only coarsely. It is slow: a tile's map took about 2 seconds of one processor, where its normals take 3 ms, and a view has a hundred tiles. And the scoring job would still need its own copy of the arithmetic in the pipeline.
3. **Shadow maps.** The page draws the ground a second time as the sun sees it, into a picture of depths, and each pixel asks that picture whether something is nearer the sun. Nothing is stored and the shadows are as fine as the picture. It is the usual answer in a game, where the things that cast shadows move. Here it draws the frame's 61 million triangles again for every picture, every time the sun or the set of tiles changes; it can only be cast by ground the page holds, so the stream would have to fetch tiles toward the sun that the view does not show; three pictures of 2,048 texels a side are 48 MB; and it gives the scoring job nothing.

How accurate each is, as the distance a shadow's edge is from the true one on average over the four times of day measured:

| | Edge is out by |
| --- | ---: |
| Horizon map, 23 directions, places 8 m apart | 1.3 to 1.9 m |
| Horizon map, 23 directions, places 16 m apart | 2.0 to 2.6 m |
| Horizon map, 12 directions, places 8 m apart | 1.8 to 3.4 m |
| Shadow map, texels of 2.25 m (the test area's width over 2,048 texels) | 1.8 to 2.3 m |
| Shadow map, texels of 4.5 m | 2.6 to 3.2 m |

Accuracy does not separate them. A shadow map over one small area is a little sharper; stretched over a view of many kilometers it is not. What separates them is where the work is done and who else can use the result.

## Decision

Shadows come from horizon maps made by the pipeline (option 1). The page looks the shade up, and the hours of sun are summed from the same maps.

**What a map holds.** For each place, 23 numbers: the height of the skyline in 23 directions, 11.25 degrees apart, from a bearing of 56.25 degrees to 303.75 degrees on the grid. Over the whole year and the whole box the sun is never outside 57.7 to 303.2 degrees, so the northern third of the circle is not stored. Each number is one byte, a count of steps of 75/255 of a degree from level, and a skyline below level is stored as level. The sun is never higher than 73.1 degrees here, so nothing above 75 needs telling apart. Rounding to a byte changed no result by more than 0.1 m.

**More directions before more places.** With 12 directions the sun can stand 11 degrees from the nearest stored one, and a distant ridge's skyline changes a lot in 11 degrees. 23 directions at places 16 m apart are as good as 12 directions at 8 m, and better at the worst time of day, in half the bytes.

**Which tiles have one.** Every tile from level 2 up has a horizon file: 129 places a side, every fourth sample of the tile, which is 16 m apart at level 2. A tile at level 0 or 1 reads the part of its level 2 tile's map that lies over it. From the sizes measured, that is 1,967 files and about 0.45 GB for the whole range. Files for level 1 as well would be 1.5 GB, and for every tile 5 GB.

**How a map is made.** From each place the bake walks toward each direction over the finest heights, a meter at a time for the first 64 m and then in steps of one sixty-fourth of the distance walked, to the edge of the built ground, and keeps the steepest line of sight it finds. It stops early once no ground in the box could stand higher. That is the walk the measurement used, at 1.1 microseconds for a place and a direction on four processors, which makes the range's 753 million about a quarter of an hour of arithmetic, before the reading and writing of files. The step that does it over the whole range, the file's header and where the files sit beside the terrain are [issue 164](https://github.com/carsonbentley/facet/issues/164).

**Changed on 2026-12-31, when that step was built.** The bake walks the terrain's 4 m level near a place and coarser levels further out, not the 1 m heights. Measured on the same test area against the same slow shadows, that puts a shadow's edge 1.9 to 2.5 m out where the 1 m walk puts it 2.0 to 2.6 m out, and the bake reads 1,464 terrain tiles and not 22,654. The coarse levels' files are cut from the level 2 places and not walked again, so 530 million skylines are walked and not 753 million. The whole range came to 0.28 GB in 1,967 files. The measurements and the file's bytes are on [the horizons page](../architecture/pipelines/horizons.md).

**How the page uses it.** A map is a texture of six layers of four bytes, 0.38 MB. The shader reads the skyline either side of the sun's bearing, blended between places by the graphics card's own filter, and blends the two by bearing. Ground whose skyline is above the sun gets the sky's light only. The light fades in over half a degree, the width of the sun, so a shadow's edge is soft far from the ridge that casts it and sharp close to it, as a real one is. Nothing is drawn again when the sun moves: the frame changes two numbers. The maps are fetched only when the light is switched to the real sun.

**Which sun.** A frame still has one sun. It is the sun as it stands at the place the camera looks at, not at the middle of the box, so it is exact at the middle of the view and a hundredth of a degree off for each kilometer away from it. A sun for each tile would put a step in a shadow where a coarse tile meets a fine one, because their middles are kilometers apart. The hours of sun are not drawn, so each place there takes its own sun.

**The hours of sun.** The pipeline sums the same lookup over a day: for each place, at steps through the daylight, is the sun above the skyline. Against the slow way, on 21 December, a map of 23 directions at 16 m was 16 minutes off on average over a day of 4.6 hours of sun, and 4 minutes where the map has a place exactly where the hours are wanted. A job that wants hours at its own places can walk for those places. What that job publishes is [issue 161](https://github.com/carsonbentley/facet/issues/161)'s to settle, with one measurement in front of it: inside a cell of 500 m, the spacing of the conditions grid, the hours differ from place to place by 1.8 hours, and the place at a cell's middle is 1.4 hours from the cell's mean. One number for 500 m does not say how much sun a run gets.

The technique was the leaning told to Carson on 2026-12-27, to be confirmed by measurement. The directions, the byte, the 16 m and the choice of sun were filled in when this record was written. Carson asked on 2026-12-17 that the project never pass the free plan, which is why the finest maps are left out and not because 8 m would look worse.

## Consequences

- **Dragging the time slider is free.** No tile is drawn twice and no picture is made again. The cost is two reads of a texture at each pixel, which is not yet timed on a real graphics card; nothing in this record is, because the test machines draw in software.
- **The map and the score agree.** One bake decides what shades what, and the page and the scoring job both read it.
- **Shadows cross tile edges and levels of detail by themselves.** Every map is made from all the ground, so the ridge that shades a tile does not have to be loaded, and a coarse tile and a fine one beside it were given the same skyline.
- **A shadow is known to 16 m, however close the camera is.** Its edge is 2 to 2.6 m from the true one on average on a December day, and the shadow of something narrower than the spacing, a cliff band or a gully wall, is smoothed away. Close up, the page's own lighting still darkens a face that turns from the sun, from normals 1 m apart.
- **About 0.45 GB more in the bucket, and one more request for each level 2 tile in view.** Two copies of the terrain, the horizons and the conditions folder at its ceiling are 7.6 GB, under the 8 GB cap. The estimate rests on five tiles of steep ground, and issue 164 reports the real figure: 0.28 GB.
- **A new terrain version needs its horizons baked again.** They are published as a version of their own, so the terrain's files stay as they are.
- **Memory is still to be measured.** A map is 0.38 MB and serves up to sixteen tiles at full detail, so a view needs far fewer maps than tiles. [Issue 159](https://github.com/carsonbentley/facet/issues/159) flies the budget test with them counted in before the phone gets them.
- **Nothing outside the box casts a shadow.** The Oquirrhs to the west and the Uintas to the east are not in the terrain, so ground near the box's edge is lit for the first and last minutes of a day when a real range would still shade it. Trees and buildings cast none either: the lidar heights are bare ground.
- **Issue 159 becomes two.** The bake and its publishing are issue 164, and 159 is the page's part.
- **Reversing it is cheap.** The terrain tiles are untouched. Finer shadows are the same files for level 1, another gigabyte, with no change of format. Shadow maps stay possible beside the horizon maps if something that moves ever needs a shadow. Revisit if a photograph ([issue 160](https://github.com/carsonbentley/facet/issues/160)) shows the 16 m, if the terrain grows past the box, or if the bucket's cap changes.
