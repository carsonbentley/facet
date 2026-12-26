# Layers

A layer is a color laid over the ground: elevation, snow depth, wind, slope, aspect and ski runs. This page describes how the renderer draws any number of them without knowing what they are. The decision and the options turned down are in [ADR 012](../../adr/012-layer-plug-in-contract.md).

## In short

- **A layer is one file.** It declares a name and a legend, one shader function, and a few numbers. `client/src/layers/elevation.ts` is the whole elevation layer, about 50 lines.
- **The renderer joins the layers' shader functions to its own once, when the page starts.** There is one pipeline and the ground is drawn once, however many layers are on.
- **On and off is one number per layer.** Nothing is rebuilt. With every layer off, the frame is bit for bit the one drawn before layers existed, and a test checks it.
- **Elevation, snow depth, wind, slope, aspect and runs exist so far.** Each has a switch on the page and shows its legend while it is on. Any of them can be on together.
- **A layer may have a picture of its own for each tile.** The runs layer does: the runs and lifts that cross the tile, drawn by the page.
- **Or one grid for the whole box at one moment.** The snow depth layer does: 97 by 247 numbers, the same for every tile, with a slider that moves through the days there are. The wind layer has three numbers at each of those samples, and a slider of hours.

## What a layer declares

`client/src/layers/layer.ts` has the contract.

| Part | What it is |
| --- | --- |
| `id` | Names the layer in code and in its shader |
| `title`, `legend` | Its name on the page, and each color it draws with what the color means |
| `note` | A sentence or two under the legend, for what no color says: whose the numbers are and how far to trust them |
| `stage` | `ground`: its color replaces the ground's own before the light, so the sun still shades it. `ink`: it is laid over the lit ground and looks the same in shadow |
| `wgsl` | One function, `fn layer_<id>(surface: Surface, values: LayerValues) -> vec4f`. It returns a color and, in `a`, how much of it to lay over what is beneath |
| `values` | Up to 16 numbers of its own each frame: band edges, a threshold, a time |
| `picture` | True if the layer has a picture for each tile. Its function then reads `layer_<id>_picture` |
| `grid` | True if the layer has a grid for the whole box at one moment, of one to four numbers at a sample. Its function then reads `layer_<id>_grid` |

The function is told about the ground under the pixel in a `Surface`: where it is in meters east, north and up, the unit normal, and where the pixel lies in its tile. Height and normal are the ones the terrain shader has already worked out for the level of detail drawn there, so a layer changes level as smoothly as the ground does and cannot pop.

The list of layers is `client/src/layers/index.ts`. Adding a layer is adding its file and one line there.

## How they are joined

`terrain.wgsl` has three comments that mark where layers go: one where they declare their functions, and one in the fragment shader for each stage. `composeShader` puts each layer's function at the first mark and a call to it at its stage's mark:

```wgsl
if (layers[0].strength.x > 0.0) {
  let laid = layer_elevation(surface, layers[0]);
  ground = mix(ground, laid.rgb, clamp(laid.a * layers[0].strength.x, 0.0, 1.0));
}
```

`layers` is one uniform array, 80 bytes a layer: its strength and its 16 numbers. The renderer writes it each frame. A layer that is off costs the comparison in the first line and nothing else.

WGSL has no way to include a file, so the shader is joined as text, and a mistake in one layer's function fails the whole pipeline. `composeShader` remembers which lines each layer wrote, and the renderer puts the layer's name in front of whatever the compiler says about them. A layer with a bad name, or a second layer of the same name, is refused before anything is compiled.

## The elevation layer

The ground colored by its height above sea level: valley green at 1,200 m, through dry grass, rock brown and gray, to snow white at 3,600 m, the same color for the same height anywhere in the range. The ground's own tint also runs with height, but between the lowest and highest ground on screen, so it says nothing about how high a place is.

It needs nothing but the height, which is why it is the first layer: it tests the contract and nothing else.

## The slope layer

![A square kilometer above Alta with the slope layer on](slope-layer.jpg)

*A square kilometer above Alta from the test browser, slope layer on: yellow from 30 to 35 degrees, orange-red from 35 to 45, purple steeper than 45. Ground under 30 degrees keeps its own color.*

How steep the ground is, in the three bands avalanche terrain is read by. `client/src/layers/slope.ts` is the whole of it.

- **The slope comes from the normal the tile already has** ([ADR 020](../../adr/020-normals-for-lighting.md)): the angle between the normal and straight up is the slope angle. No files and no extra texture reads.
- **A band's color covers 80% of the ground's own**, before the light, so the relief still reads through it.
- **A band starts over the width of one pixel**, so its edge is a clean line at any zoom and not a staircase.
- **It went in without touching the terrain shader or the renderer**: one new file and one line in the list. That was the test ADR 012 set for the contract.
- **The slope is the slope of the level drawn.** Far ground is drawn from coarser samples, which are smoother, so a short steep step that shows close up can be under 30 degrees from far away. The bands change with the ground's shape as it morphs, and do not jump.

## The aspect layer

![The made-up test hills from above with the aspect layer on](aspect-layer.jpg)

*The two made-up test hills from nearly straight above, aspect layer on. Each color is one of the eight compass sectors a slope can face. The flat ground between them keeps its own color.*

Which way a slope faces, in eight sectors of 45 degrees: blues for the north side, where snow stays cold and shaded, through green and yellow to orange and red for the south and south-west, which get the sun. `client/src/layers/aspect.ts` is the whole of it.

- **The direction is the horizontal part of the same normal** the slope layer uses.
- **Ground under 5 degrees is left uncolored.** It faces nowhere in particular, and a compass color there would be noise.
- **North is grid north.** The grid is 0.4 degrees off true north at the Wasatch ([ADR 009](../../adr/009-projection-and-grid.md)). A sector is 45 degrees wide, so this moves no slope that matters and is left uncorrected. The sun's direction at M7 will need the correction.
- **A sector's color covers 70% of the ground's own**, before the light.
- **It also went in as one file and one line.**

## A picture for each tile

Slope and aspect are worked out from what every tile already carries. Runs are not: they are lines from a file. A layer like that sets `picture`, and the shader is then given one more texture for the tile being drawn, `layer_<id>_picture`. The layer's function reads it with `picture_at`, which finds the pixel's place on the tile and returns the color there and how much of the pixel it covers.

- **The picture lies over the tile from its north-west sample to its south-east one**, so the pictures of two tiles meet exactly where the tiles do.
- **A tile is given what makes its picture, not the picture.** `paint` on a tile takes a function that returns a canvas. The renderer calls it when the tile is first put on the GPU, frees the picture when it frees the rest of the tile, and calls it again if the tile comes back. A tile that is held and not drawn has no picture.
- **A tile with nothing to show has no picture.** The function may return nothing, or the tile may be given no function at all. The shader then reads one clear texel that every such tile shares, and the layer adds nothing there.
- **The picture is counted in the tile's memory**, four bytes a pixel, so the tile budget ([streaming](streaming.md)) sees it.
- **Its numbers are a canvas's own:** sRGB, already multiplied by their cover. `picture_at` divides the cover out and turns the color into linear light. Blending between a line and clear ground therefore does not darken the line's edge.

## A grid for the whole box

Snow is known to about a kilometer, and the terrain is cut into 30,310 tiles that go down to 1 m. A picture of the snow for each tile would cut the same few numbers 30,310 ways. So a layer may instead set `grid`, and have one small grid for the whole box at one moment ([ADR 028](../../adr/028-conditions-snapshot-format.md)).

- **One texture, the same for every tile.** It sits with the frame's own data, not a tile's, so a tile holds nothing for it: 48 kB on the GPU for a snow snapshot, where one terrain tile takes 2.77 MB.
- **The page gives the renderer a grid with `setGrid`:** its columns, rows and numbers, where its north-west sample lies in the world and the meters between samples. Giving another frees the one before. The next frame draws it.
- **The layer's function reads it with `grid_at`,** which finds the pixel's place in the box from its place in the world, reads the four samples around it and blends them. It returns the value and how much of the blend had one.
- **The numbers stay whole numbers on the GPU**, as the file has them, and the shader does the blending. A GPU will not blend whole numbers itself, and it must not here: 65,535 means no value, and blended as a number it would be the deepest snow there is.
- **A sample with no value takes no part.** Beside a lake the value is the land's alone, and the share that had a value falls toward the water, so the layer fades out there.
- **Until a layer is given a grid, no place has a value** and the layer adds nothing. The frame is byte for byte the ground alone.
- **Nothing is blended between two moments.** The grid on screen is one snapshot's ([ADR 014](../../adr/014-time-model.md)).

### More than one number at a sample

Wind is an arrow, and an arrow is two numbers. So a grid may have up to four numbers at each sample, and `setGrid` takes them as one array of the whole grid for each number, which is how the `FCG2` file holds them ([ADR 029](../../adr/029-wind-source-and-hours-kept.md)).

- **Still one texture.** One number is a texture of one channel, two of two, and three or four of four, because no texture has three. An hour of wind is 192 kB on the GPU.
- **The shader's side does not change with the count.** Every such texture is read as whole numbers, so one pipeline layout serves them all, and a layer with no grid yet reads the same 1 by 1 texture of no value.
- **`grid_blend_at` blends each number by itself,** at any place on the map and not only under the pixel. `grid_at` is that for one number under the pixel.
- **A sample with 65,535 in any of its numbers has no value.** Half an arrow is no arrow.
- **What the numbers mean together is the layer's business.** The blend gives the wind layer the two parts of the arrow between samples. The layer works out the length from them. The grid code never learns that two of its numbers belong together.

## The snow depth layer

![The Alta test area colored by the snow depth of 20 December 2026](snow-depth-layer.jpg)

*The Alta test area from the test browser with the real snow depth for 2026-12-20, 23:00 MST the evening before. Four square kilometers is about sixty of the grid's samples, so the color hardly changes across it. That is what the source knows.*

How deep the snow lies, from the daily SNODAS grid the [conditions job](../../../pipeline/conditions/README.md) publishes ([ADR 006](../../adr/006-snow-model.md)). `client/src/layers/snow-depth.ts` is the layer, and `client/src/conditions/` reads the files.

- **Six colors by depth:** pale ice at 10 cm, through blue at 50 cm, 1 m and 1.5 m, to violet at 2 m and 3 m and deeper, blended between. Blue and not white, because bare high ground is drawn pale already.
- **Snow under 1 cm is not drawn.** From there to 10 cm the first color comes in gradually, so the snow line is not a hard edge the source does not have.
- **The color covers 85% of the ground's own**, before the light, so the relief still reads through it.
- **It is laid before the slope layer.** With both on, the slope bands show over the snow.
- **The grid's place follows from the box.** Every conditions grid spans the box from edge to edge, so the page needs only the grid's counts of columns and rows to know where each sample lies. A grid whose counts do not have the box's shape is refused.
- **`grid.bin` is unpacked with the code that unpacks a terrain tile.** The packing is the same under another header (`unpackSamples` in `client/src/terrain/fht1.ts`).
- **The switch is gray until the index of snapshots has arrived**, and for good if it never does. The page is then as it was without the layer.
- **The page credits SNODAS** in its corner note once the layer can be used.

## The wind layer

![A made-up wind on the made-up hills: the color of its speed, and arrows that turn with it](wind-layer.jpg)

*A made-up wind on the test hills, from the test browser: light in the west and a gale in the east, turning from one edge of the hills to the other. Arrows lie on the ground, so they bend over a hill.*

How hard the wind blows and which way, for one hour, from the grid the [conditions job](../../../pipeline/conditions/README.md) makes from NOAA's HRRR model ([ADR 029](../../adr/029-wind-source-and-hours-kept.md)). `client/src/layers/wind.ts` is the layer.

- **The file has three grids:** the wind's part to the east, its part to the north, and the gust, in tenths of a meter a second. `decodeGrids` in `client/src/conditions/grid.ts` reads an `FCG2` file by unpacking each grid as the one grid of a snow file is.
- **The parts are blended first and the speed worked out after.** Between a west wind and an east wind of the same strength the air is still. Blending the two speeds would say it blows as hard there as on either side. A test draws exactly that.
- **Six colors by speed:** pale green at 2 m/s, green at 5, yellow at 10, orange at 15, red at 20, plum at 30 and stronger. None is a blue, which is the snow's. The legend says miles an hour first, as the avalanche forecast does, with meters a second beside.
- **Air under 0.5 m/s is not drawn** and has no arrow. From there to 2 m/s the first color comes in gradually.
- **Arrows point the way the wind blows,** toward where the air is going. One stands in the middle of every square of three samples, 1.5 km on the real grid and half a cell of the model, and shows the wind at its own middle, so it is straight on the map.
- **Far from the camera the squares double,** up to eight times the side, so that an arrow is never much shorter than 20 pixels. Which size a square is drawn at is decided by how far its own middle is from the camera. Every pixel of an arrow therefore decides alike, and no arrow is cut in two where the size changes.
- **An arrow's edge is softened over one pixel** at any distance, from how much ground the pixel spans.
- **The color covers 75% of the ground's own**, before the light. It is laid after the snow and before the slope bands: with snow and wind both on the wind shows most, and slope bands show over both.
- **The legend carries a note:** that this is the wind 10 m above the ground in a weather model whose cells are 3 km wide, that summits and ridges blow harder than it says and trees are calmer. A layer's `note` is shown under its colors.
- **The gust is in the texture and is not drawn yet.**
- **The page credits the model** in its corner note once the layer can be used.

## The time slider

`client/src/conditions/controls.ts` is the slider, and `client/src/conditions/snapshots.ts` reads the index it moves through.

- **One stop for each snapshot there is.** The page reads `conditions/index.json` once, and the slider has as many stops as the index lists snow depth snapshots, oldest on the left. It opens on the newest.
- **A grid is fetched when the slider stops on it.** One request of 16 to 22 kB. The last eight looked at are kept, so going back costs nothing, and a snapshot never changes, so the browser keeps each for good as well.
- **The moment is said in mountain time with its zone,** such as "Sun, Dec 20, 11 PM MST", whatever the reader's own zone. SNODAS is for 06:00 UTC, which is 11 at night the evening before in Utah's winter.
- **A gap is said, not filled.** When days are missing between a snapshot and the one before it, a line under the slider says how many. The slider never stops on a day that has no snapshot.
- **A grid that arrives after the slider has moved on is kept and not shown.** What is on screen is always the moment the text says.
- **A snapshot that cannot be loaded leaves the ground bare** and says so under the slider. The snapshot before is not left on screen under this one's time.
- **The slider is on the page while the snow layer is on.**
- **The wind has a slider of its own,** made by the same code, whose stops are the hours the index lists. Its gaps are counted in hours. Snow is for one moment a day and wind for every hour, so one slider for both would have to show one of them at the wrong time or leave it blank at most stops.
- **The index is read once for both layers.** Each layer then fetches only the files its own slider stops on, and keeps its last eight.

## The runs layer

![A made-up run, lift and open slope drawn on the Alta test tiles](runs-layer.jpg)

*A test frame. The green run, the red lift and the blue open slope are made up for the test and lie on tiles of three levels of detail. The real lines are OpenStreetMap's and are not in the repository.*

`client/src/layers/runs.ts` draws ski runs and lifts. The lines come from the resort pipeline as one file in the terrain's own grid ([the resort pipeline](../pipelines/resort-runs.md)). Why they are drawn into pictures by the page, and not published as pictures or drawn as geometry, is [ADR 013](../../adr/013-runs-drawn-into-tile-textures.md).

- **One file, fetched once.** The page asks for it after the terrain. When it arrives, every tile already loaded is given its painter and every later tile gets one as it loads. Until it arrives the layer's switch cannot be used, and if it never arrives the page is as it was without the layer.
- **The lines are moved into the page's world when the file is read.** The file has them on the map, in UTM 12N, with northings in the millions of meters. The page measures its world from the middle of the terrain ([coordinates](coordinates.md)), so each point has that origin taken off once, and after that a line and a tile are in the same numbers.
- **A tile's picture is the lines that cross it**, found by each line's bounding rectangle among about 2,200. Most tiles have none and get no picture: 1,117 of the box's 30,308 tiles have a run or lift on them.
- **512 pixels a side, drawn with the browser's 2D canvas.** A run is a line 3 pixels across with a pale edge, colored by its grade as resorts sign it: green, blue, black, and gray where the map gives no grade. A lift is a red line, drawn over the runs. An open slope is its outline with a light fill.
- **Lines keep about their width on screen.** A coarser tile covers more ground with the same 512 pixels, and is drawn when the ground is farther away, so a run is 3 m wide on a 1 m tile and 24 m wide on an 8 m tile and looks much the same in both.
- **Drawing is on the page's thread, when the tile is first shown.** It measured half a millisecond for a typical 1 m tile and 36 ms for the one coarsest tile (ADR 013). A worker is the next step if a frame is seen to drop.
- **The page credits OpenStreetMap** in its corner note once the lines are on it ([ADR 017](../../adr/017-openstreetmap-data-kept-apart.md)).

### Picking a run

A click on a run or lift picks it. `client/src/layers/pick.ts` is the whole of it, with the ray in `client/src/camera/ray.ts`.

- **The click is followed to the ground.** A ray from the camera through the clicked point is walked forward over the heights the page has loaded, in steps of a hundredth of the distance, until it goes under the ground, and the crossing is then closed in on.
- **The nearest line within 8 pixels is the pick.** Eight pixels is turned into meters at that distance, so a far run is as easy to hit as a near one. If no line is that near and the point is inside an open slope, the slope is the pick. Bare ground and sky pick nothing, which is also how a pick is dropped.
- **The picked one is drawn with a bright edge.** Every loaded tile is handed to the painter again, and the pictures of the tiles in view are made again with that one line drawn last, yellow round it. Nothing is fetched.
- **A note at the top says what it is:** its name, what kind of run or lift, the resort and its length on the map, such as "Wildcat. Chair lift, Alta Ski Area, 1.1 km".
- **A drag is not a click.** The pointer has to come up within 4 pixels of where it went down. Switching the runs layer off drops the pick.

## The switches and the legend

![The layers panel over the Alta test area with the slope layer on](layer-switches.jpg)

*The panel in the page's top left corner, under the sun's sliders, with the slope layer on. The ground behind it is a test frame, put there for the picture.*

Each layer has a switch on the page, and a layer that is on shows its legend under its switch. `client/src/layers/controls.ts` is the whole of it.

- **The panel is made from the renderer's list of layers.** The page itself holds an empty panel. A switch and a legend are made for each layer from its title and its legend, so a new layer needs no change to the page or to this file.
- **Each switch works alone.** Any of the layers can be on together. They are laid over the ground in the order of the list: elevation first, then snow depth, wind, slope and aspect, so with several on the later ones show most. Runs are ink over the lit ground and show over all of them.
- **A layer can be waiting for what it shows.** Its switch is gray and cannot be used until the page says the layer is available. If a layer loses what it shows while it is on, it is switched off.
- **A switch sets one number**, the layer's strength, to 1 or 0, and asks for one new frame. Nothing is compiled or uploaded.
- **Everything starts off**, so the page opens showing the ground as it is.

## How it is tested

`client/test/layers.test.mjs` draws frames in the test browser with the layer on. `client/test/shade.mjs`, the CPU copy of the shading, has a copy of the layer's colors.

- **The shader the page's layers make compiles**, and every layer has a title and a legend.
- **A mistake in a layer is reported with the layer's name.** A layer whose function uses a name that does not exist is added, and every message starts with that layer.
- **The colors are the model's.** On the made-up hills every compared pixel is within 8 steps of 255. On the real tile at Alta half the pixels are within 3, at full strength and at half strength, and the same frame does not fit the model at the other strength.
- **Off is off.** A frame drawn after the layer has been on and off again is byte for byte the frame drawn before.

Each check was seen to fail with the code broken: with the layer's lowest height moved by 300 m, and with the two stages swapped.

For the slope layer:

- **Known slopes get their band.** The made-up hills have a formula, so the slope under any pixel is known, and they reach 41 degrees. Pixels under 30 degrees, from 30 to 35 and from 35 to 45 are all compared, at least five of each, and every one is within 8 steps of the model. Pixels within a degree of where a band starts are left out, since they may be either side of the line.
- **The real tile fits too**: half of the compared pixels within 4 steps.
- **No change of band at a level change.** A 2 m tile and the four 1 m tiles under it are drawn from where either may be on screen. 0.2% of the pixels differ clearly with the layer on. Drawn from their own samples without morphing, 19% do.

For the switches:

- **The app's own panel is clicked.** The test takes the panel out of the page's `index.html`, loads the page's stylesheet, attaches the app's switches over a real renderer and clicks them one after another, so that every pair of layers is on together once.
- **After each click** every switch, the renderer's strength for its layer and whether its legend can be seen all agree, for every layer, and each legend is the layer's own, color for color.
- Seen to fail with every switch wired to the first layer, and with the stylesheet rule that hides a legend taken out.

For the aspect layer:

- **Slopes of known direction get their sector.** The hills are round, so they face every way. From above, flat ground and all eight sectors are among the compared pixels, and every one is within 8 steps of the model. Pixels within 4 degrees of the line between two sectors are left out.
- **The real tile fits**: half the compared pixels are within 4 steps.
- Seen to fail with east and north swapped in the layer.

For a layer's picture, in `client/test/pictures.test.mjs`, a test layer shows its picture as it is: half red, a quarter half-clear blue, a strip of gray:

- **Every compared pixel is turned back into its place on the tile** and is within 3 steps of what the picture has there: the red, the gray as it went in, the blue mixed half and half with the ground, and the ground alone where the picture is clear.
- **Half strength** mixes the red half and half with the ground.
- **No picture is no change and no memory**: the frame is byte for byte the one with the layer off, and the tile holds what a bare tile holds.
- **Memory and making again.** A 64 pixel picture adds 16,384 bytes. A tile that was put on the GPU and freed holds nothing, and drawn again its picture is made a second time and the frame is the same.
- Seen to fail with the cover not divided out, the color not turned to linear light, east and south swapped, pictures kept when the tile is freed, and their bytes not counted.

For the runs layer, in `client/test/runs.test.mjs`, a made-up run, lift and open slope lie on the Alta test tiles:

- **On one 1 m tile** every pixel whose ground is within half a meter of the run's line is the run's green, every pixel on the lift's line is red, the inside of the open slope is the ground mixed with blue, and the 80,000 pixels more than 6 m from every line are exactly the ground.
- **A tile no line comes near** has no picture and is drawn as it was.
- **Through the stream**, with tiles of several levels in view, the run is one unbroken green line down the frame and no green lies off it.
- **Lines that arrive after the tiles** give byte for byte the frame of lines that were there first.
- **The switch** cannot be used while the layer waits, works once it is available, and goes off with the layer if the lines are lost.
- **A click** on the run, 6 pixels beside it, on the lift, inside the open slope and on its edge picks each, and the note's words are checked. A click 14 pixels off the run, on bare ground and on sky picks nothing.
- **A picked run** is yellow beside its line and still green on it, and every pixel more than 8 m from it is exactly as it was.
- Seen to fail with tiles not handed to the painter, repainting left out, the picture upside down, every tile given every line, a reach of 20 pixels, the ray upside down, the picked run drawn like the rest, and open slopes never counted as hit.

For a grid for the whole box, the snow depth layer and the slider, in `client/test/conditions.test.mjs`. The index and grids it reads are made up, and written by the pipeline's own packer (`client/test/fixtures/conditions/make.py`):

- **The files are read as the pipeline wrote them:** every number of three days' grids, the sample with no value, and where the grid lies in the world.
- **What is not a grid is refused:** another header, a wrong length, and counts that do not have the box's shape.
- **The depth is blended as the model says.** A grid of sixteen depths from none to past the last color is laid over the made-up hills, and every compared pixel is within 8 steps of the CPU copy of `grid_at` and the colors. The same frame does not fit the grid turned round.
- **No value takes no part.** A grid with a column of no value down its middle fits the model, and does not fit a model that reads 65,535 as a depth.
- **A grid over half the ground** leaves the other half byte for byte as it was. So do no grid at all, a grid with no values, and snow of 1 cm.
- **On streamed tiles** the made-up grid, placed as the page places a snapshot, colors the Alta test tiles as the model says for that place in the box (`client/test/pyramid.test.mjs`).
- **The grid cache** fetches nothing it holds, drops the one asked for longest ago, and tries a failed one again.
- **The app's own slider is moved.** It opens on the newest snapshot, each stop says its moment in mountain time and tells the page which snapshot to show, the missing day is said at the stop after it, and trouble is said until the slider moves.
- Seen to fail with 65,535 blended as a depth, north and south swapped, thin snow drawn, the share with a value ignored, and the count of missing days off by one.

For the wind layer, in `client/test/wind.test.mjs`. The fixture has three made-up hours, each a file of three grids from the pipeline's own packer:

- **The files are read as the pipeline wrote them:** every number of all three grids of each hour. A file whose length does not fit its count of grids is refused.
- **The color and the arrows are the model's.** A wind that strengthens to the east and turns from south to north is laid over the hills. `shade.mjs` has a copy of the colors and of the arrow's shape and place, and every compared pixel is within 8 steps of it, with at least twelve of them inside an arrow. A pixel within two of its own widths of an arrow's edge is left out.
- **The same frame does not fit the wind turned round,** though its speeds are the same, nor the wind with east and north changed over.
- **Between two winds that meet the air is still.** A west wind beside an east wind fits the model, and does not fit a model that blends the speeds.
- **One number missing is the sample missing.** A sample with only its north part missing takes no part.
- **Two sizes of square in one frame.** With samples 34 m apart the far half of the hills has arrows twice the size, and pixels inside arrows of both sizes fit.
- **No grid and still air** leave the frame byte for byte the ground alone.
- **The app's slider over the hours** says each in mountain time and says "the 2 hours before this one" at the stop after the gap.
- **The legend's note** is on the panel word for word, checked with the other layers' legends.
- Seen to fail with the arrows pointing upwind, with one size of square only, and with a sample that lacks one number blended in.

## What is not built yet

- **The wind layer has not been seen on the live page.** As with snow, the tests draw it on test frames. A person has to look at the real hours on the real ground.
- **Where the arrows change size there is a ring** in which a large arrow and a small one can overlap, and a square here and there has none. Every arrow drawn is whole and right. Tidying the ring needs each square to know what its neighbours decided.
- **The gust is not drawn.** It could be a second color scale on the same layer or a number in a note under the pointer.
- **Stations as points** on the wind layer, with their own readings, wait for the same decision as SNOTEL sites (issue 146).
- **The wind's colors have not been judged by eye.** The steps are round numbers. If most hours sit in two colors, the steps move.
- **The snow layer has not been seen on the live page.** The tests draw it on test frames and move the slider on its own panel. That the two work together on the real canvas, with the real index, needs a person to look.
- **SNOTEL sites as points** with their own readings are [issue 146](https://github.com/carsonbentley/facet/issues/146). Where the page gets their places has to be settled first.
- **Snow water and new snow** are published each day beside snow depth and have no layer yet. Each would be a file like `snow-depth.ts` and a line in the list, on the same slider.
- **The index is read once.** A page left open past the index's five minutes does not ask again, so a snapshot published meanwhile shows after a reload.
- **The snow's colors have not been judged by eye over a whole winter.** The steps were chosen from the record depths in ADR 028. If most of the season sits in two colors, the steps move.

- **The real runs have not been seen on the page.** The file of lines has to be published first, and the page then looked at by a person. Until it is published the runs switch stays gray on the live page.
- **A picture is counted once it is made, not before.** A tile with runs holds 1 MB more on the GPU than a tile without, and the stream learns that in the frame the tile is first drawn. About one tile in 27 has a picture. How the budget behaves with many of them in view has not been measured.
- **The click itself has not been tried on the page.** The tests pick with the page's own function at chosen pixels. That a click on the real canvas reaches it, and that a drag does not, needs a person.
- **A picked run's numbers on the live page.** The note adds length, fall, steepness and facing when the file carries them ([how they are measured](../pipelines/resort-runs.md)). The published file gets them once the whole-range terrain is published, because the measuring reads those tiles.
- **The real page with a layer on has not been looked at.** The test browser cannot show the page's own canvas, so the switches are tested on the panel and the layers on test frames. A person has to look at the two together.
- **Strength between off and on.** The contract takes any strength from 0 to 1 and the page offers only the two ends. A slider for each layer can come when a layer needs one.
- **The 45 degree and steeper band is not checked on a known slope.** The made-up hills stop at 41 degrees. The real tile has such ground and fits the model there, pixel by pixel less exactly.
- **The cost of several layers on a real GPU.** Not measured. One layer adds a comparison and a few multiplications a pixel.
