# Cast shadows

With the light on the real sun, ground stands in the shade of other ground: a slope that faces the sun is dark when a ridge is between them. The shade is not worked out on the page. The pipeline has walked the ground once and published, for a grid of places on every tile, how high the skyline stands in each direction the sun can be in ([the horizon files](../pipelines/horizons.md)). The page reads those files and, at every pixel, asks one question: is the sun above the skyline here? Why it is done this way and not by drawing the ground a second time from the sun is [ADR 015](../../adr/015-shadows-from-horizon-maps.md).

The code is `client/src/terrain/fhz1.ts` for the file, `client/src/terrain/horizons.ts` for which maps are held, and about thirty lines of `client/src/shaders/terrain.wgsl` for the lookup.

## When anything is fetched

Nothing, until "Light from the real sun" is switched on. The map light casts no shadows: it is a convention for reading relief and stands where the sun never does.

At the switch the page fetches the horizon files' manifest, once, and checks that the files were walked over the terrain it is drawing: the manifest carries the hash of the terrain's tiles, and the terrain's own manifest has to carry the same one. A skyline from other ground would put shade in the wrong places and look right. If the check fails, or there are no files, the page is lit as before and the console says why. The Alta test area the page falls back to has no horizon files, so it has no shadows.

From then on each frame asks for the map of every tile it draws, at most four fetches at a time. A fetch for a map the view no longer reads is called off.

## One map a tile, or a part of one

A horizon file holds 129 by 129 places, four of a tile's squares apart, and 23 directions at each. There is a file for every tile of 4 m samples and coarser. The two finest levels have none: a 1 m tile reads a sixteenth of the 4 m tile's map above it, and a 2 m tile a quarter. Each tile is given three numbers, where its part begins and how big it is, and the shader does the rest.

The same three numbers cover a map that has not arrived. A tile whose own map is still on its way reads the part of the finest loaded map above it, so shade is on the ground from the first map in, and sharpens as the rest come. The corner of the page says "shadows loading for 12" while any tile is reading a coarser map than its own.

## The file, read a second time

`fhz1.ts` is written from the table of bytes on the [pipeline's page](../pipelines/horizons.md), not from the pipeline's code, as the terrain tile's reader was. A mistake the pipeline's packer and unpacker share would pass the pipeline's own tests; it cannot pass here. The reader undoes two running sums, one from the west and one from the direction before, and refuses a file that is cut short, of another kind, or laid out in a way the shader does not expect (another count of directions, another first bearing, another step). The tests read the fixtures with a third reader of their own (`client/test/horizon.mjs`) and compare byte for byte.

## In the shader

A map goes into one texture of six layers, four bytes a texel, so a direction is one byte of one layer and the 23 directions take 0.4 MB. The vertex shader already hands the fragment shader the pixel's place on its tile. Then:

```
place    = where this tile's part begins + place on the tile × size of the part
skyline  = blend of the two stored directions beside the sun's bearing,
           each blended between the four places round the point
showing  = clamp((sun's height − skyline) / sun's width + 0.5, 0, 1)
sunlight = min(frame's sun light, showing)
```

Two texture reads, both through the sampler that already blends between places. The light comes in over the sun's own width, 32 minutes of arc, so the edge of a shadow is soft by the right amount without any blurring: the further the ridge that casts it, the wider the edge on the ground. Over a level skyline `showing` is the same number the frame already had for a sun crossing a level horizon, so flat ground looks as it did before. In the shade the ground keeps the sky's light, as it does at night.

Nothing is drawn twice and nothing is made again when the time slider moves. Two numbers of one uniform change: the sun's bearing as a position among the 23 directions, and its height.

## One sun, taken where the camera looks

A frame has one sun. Until now it was the sun over the middle of the box, which is up to 0.76 degrees from the real one at the corners ([one sun for the whole box](sun.md#one-sun-for-the-whole-box)). For shading a slope that is nothing, and for the tip of a long shadow it is 90 m. So under the real sun the page now asks for the sun at the point the camera orbits, every frame: the shadows in the middle of the view are exact, and the ones at its edge are off by what the sun differs across one view.

`placeOnGrid` turns that point of the map grid into a latitude and a longitude. It is a flat approximation round the middle of the box, not the full map projection: inside the box it is within 120 m of the truth, which moves the sun by a thousandth of a degree.

## Memory

A map is 399,384 bytes on the graphics card, and they are counted in the same budget as the tiles ([streaming](streaming.md)). When the total passes the budget, maps no tile read this frame are freed before any tile is, oldest first: a map is the cheapest thing to fetch again. A map nothing has read for 600 frames is freed anyway.

Flown over the whole range with shadows cast, the test flight's fullest view read 62 maps, 7.8% of that view's bytes, and every view stayed inside the laptop budget with the same tiles drawn as without shadows. A file is 140 kB on the wire on average, so the fullest view fetches about 9 MB of skylines once the switch is on. The phone budget was already too small for the tiles alone ([issue 90](https://github.com/carsonbentley/facet/issues/90)), and shadows do not change that.

## How it is checked

`client/test/shadows.test.mjs`, in headless Chrome through the app's own renderer. The fixtures are the 18 published files for the Alta test area (3.7 MB in the repository), fetched once from the live Worker.

- **The file.** A file worked by hand from the text of the format; refusals; every fixture against the tests' own reader; a coarse tile's map holding every second place of the maps under it.
- **The lookup, on made-up maps.** The test hills under a skyline that rises across them, so the shadow's line is known: every compared pixel is the shading model's color with the sun taken away where the tests' lookup says shade. The sun between two directions, a tile reading a part of a map, the width of a shadow's edge, and a level skyline giving the frame it gave with no shadows, bit for bit.
- **Real ground.** Alta on 21 December at 9:00 and at 12:25. At nine, 58% of the ground that faces the sun is in shade and 78% of all of it; at 12:25, 8% and 27%. Pixels that came out of the shade between the two are at least 60 steps brighter. Both frames fit the model to one step in 255.
- **A third opinion.** From 1,300 points a ray is cast toward the morning sun through the test area's own ground, by code that shares nothing with the bake. Every one of the 763 rays the ground stops is shade in the files.
- **The store.** No file is asked for with the switch off; one for each map the view reads with it on; a low view across levels of detail shows no step in the shade at a tile's edge; the flight above.

Each check was seen to fail with the code broken: the blend between directions left out, the sun made twice as wide, the half texel dropped, one of the file's sums left out, a part's rows and columns swapped, and the shade never applied.

## What this does not do

- **It has not been seen by a person on the live page,** and nothing is timed on a real graphics card. The tests draw in software.
- **No reference photograph yet.** The milestone's own test, a shadow line against a photo of a known date and time, is [issue 160](https://github.com/carsonbentley/facet/issues/160).
- **Shade does not ease between levels of detail.** The ground's height eases from one level to the next; the skyline is read from whichever map the tile has. The maps agree at the places they share, and the test across levels finds no step, but it is not eased by design.
- **Places are 16 m apart at the finest.** A shadow's edge is placed to about that, and a boulder's shadow is not there at all. The numbers are on the [pipeline's page](../pipelines/horizons.md).
- **The shade named in issue 159 was the wrong mountain.** The issue spoke of Mount Superior's shadow across Little Cottonwood Canyon. Superior is on the canyon's north side and the winter sun is in the south, so its shadow falls away from the canyon. The morning shade on the canyon floor comes from the ridge to the south, and that is what the test is named for.
