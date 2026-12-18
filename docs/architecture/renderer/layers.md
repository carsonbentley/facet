# Layers

A layer is a color laid over the ground: elevation, slope, aspect and ski runs now, then snow and wind. This page describes how the renderer draws any number of them without knowing what they are. The decision and the options turned down are in [ADR 012](../../adr/012-layer-plug-in-contract.md).

## In short

- **A layer is one file.** It declares a name and a legend, one shader function, and a few numbers. `client/src/layers/elevation.ts` is the whole elevation layer, about 50 lines.
- **The renderer joins the layers' shader functions to its own once, when the page starts.** There is one pipeline and the ground is drawn once, however many layers are on.
- **On and off is one number per layer.** Nothing is rebuilt. With every layer off, the frame is bit for bit the one drawn before layers existed, and a test checks it.
- **Elevation, slope, aspect and runs exist so far.** Each has a switch on the page and shows its legend while it is on. Any of them can be on together.
- **A layer may have a picture of its own for each tile.** The runs layer does: the runs and lifts that cross the tile, drawn by the page. The first three need none.

## What a layer declares

`client/src/layers/layer.ts` has the contract.

| Part | What it is |
| --- | --- |
| `id` | Names the layer in code and in its shader |
| `title`, `legend` | Its name on the page, and each color it draws with what the color means |
| `stage` | `ground`: its color replaces the ground's own before the light, so the sun still shades it. `ink`: it is laid over the lit ground and looks the same in shadow |
| `wgsl` | One function, `fn layer_<id>(surface: Surface, values: LayerValues) -> vec4f`. It returns a color and, in `a`, how much of it to lay over what is beneath |
| `values` | Up to 16 numbers of its own each frame: band edges, a threshold, a time |
| `picture` | True if the layer has a picture for each tile. Its function then reads `layer_<id>_picture` |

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

Slope and aspect are worked out from what every tile already carries. Runs are not: they are lines from a file, and snow and wind will be grids from files. A layer like that sets `picture`, and the shader is then given one more texture for the tile being drawn, `layer_<id>_picture`. The layer's function reads it with `picture_at`, which finds the pixel's place on the tile and returns the color there and how much of the pixel it covers.

- **The picture lies over the tile from its north-west sample to its south-east one**, so the pictures of two tiles meet exactly where the tiles do.
- **A tile is given what makes its picture, not the picture.** `paint` on a tile takes a function that returns a canvas. The renderer calls it when the tile is first put on the GPU, frees the picture when it frees the rest of the tile, and calls it again if the tile comes back. A tile that is held and not drawn has no picture.
- **A tile with nothing to show has no picture.** The function may return nothing, or the tile may be given no function at all. The shader then reads one clear texel that every such tile shares, and the layer adds nothing there.
- **The picture is counted in the tile's memory**, four bytes a pixel, so the tile budget ([streaming](streaming.md)) sees it.
- **Its numbers are a canvas's own:** sRGB, already multiplied by their cover. `picture_at` divides the cover out and turns the color into linear light. Blending between a line and clear ground therefore does not darken the line's edge.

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
- **Each switch works alone.** Any of the layers can be on together. They are laid over the ground in the order of the list: elevation first, then slope, then aspect, so with all three on the later ones show most. Runs are ink over the lit ground and show over all of them.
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

## What is not built yet

- **The real runs have not been seen on the page.** The file of lines has to be published first, and the page then looked at by a person. Until it is published the runs switch stays gray on the live page.
- **Pictures that are fetched.** Snow and wind (M6) will fetch a tile's picture where runs draw it. The renderer takes either: a painter may return an image that was fetched. What is not built is the fetching and throwing away.
- **A picture is counted once it is made, not before.** A tile with runs holds 1 MB more on the GPU than a tile without, and the stream learns that in the frame the tile is first drawn. About one tile in 27 has a picture. How the budget behaves with many of them in view has not been measured.
- **The click itself has not been tried on the page.** The tests pick with the page's own function at chosen pixels. That a click on the real canvas reaches it, and that a drag does not, needs a person.
- **A picked run's numbers on the live page.** The note adds length, fall, steepness and facing when the file carries them ([how they are measured](../pipelines/resort-runs.md)). The published file gets them once the whole-range terrain is published, because the measuring reads those tiles.
- **The real page with a layer on has not been looked at.** The test browser cannot show the page's own canvas, so the switches are tested on the panel and the layers on test frames. A person has to look at the two together.
- **Strength between off and on.** The contract takes any strength from 0 to 1 and the page offers only the two ends. A slider for each layer can come when a layer needs one.
- **The 45 degree and steeper band is not checked on a known slope.** The made-up hills stop at 41 degrees. The real tile has such ground and fits the model there, pixel by pixel less exactly.
- **The cost of several layers on a real GPU.** Not measured. One layer adds a comparison and a few multiplications a pixel.
