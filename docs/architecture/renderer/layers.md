# Layers

A layer is a color laid over the ground: elevation now, slope and aspect next, then runs, snow and wind. This page describes how the renderer draws any number of them without knowing what they are. The decision and the options turned down are in [ADR 012](../../adr/012-layer-plug-in-contract.md).

## In short

- **A layer is one file.** It declares a name and a legend, one shader function, and a few numbers. `client/src/layers/elevation.ts` is the whole elevation layer, about 50 lines.
- **The renderer joins the layers' shader functions to its own once, when the page starts.** There is one pipeline and the ground is drawn once, however many layers are on.
- **On and off is one number per layer.** Nothing is rebuilt. With every layer off, the frame is bit for bit the one drawn before layers existed, and a test checks it.
- **Elevation, slope and aspect exist so far.** Each has a switch on the page and shows its legend while it is on. Any of them can be on together.

## What a layer declares

`client/src/layers/layer.ts` has the contract.

| Part | What it is |
| --- | --- |
| `id` | Names the layer in code and in its shader |
| `title`, `legend` | Its name on the page, and each color it draws with what the color means |
| `stage` | `ground`: its color replaces the ground's own before the light, so the sun still shades it. `ink`: it is laid over the lit ground and looks the same in shadow |
| `wgsl` | One function, `fn layer_<id>(surface: Surface, values: LayerValues) -> vec4f`. It returns a color and, in `a`, how much of it to lay over what is beneath |
| `values` | Up to 16 numbers of its own each frame: band edges, a threshold, a time |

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

## The switches and the legend

![The layers panel over the Alta test area with the slope layer on](layer-switches.jpg)

*The panel in the page's top left corner, under the sun's sliders, with the slope layer on. The ground behind it is a test frame, put there for the picture.*

Each layer has a switch on the page, and a layer that is on shows its legend under its switch. `client/src/layers/controls.ts` is the whole of it.

- **The panel is made from the renderer's list of layers.** The page itself holds an empty panel. A switch and a legend are made for each layer from its title and its legend, so a new layer needs no change to the page or to this file.
- **Each switch works alone.** Any of the layers can be on together. They are laid over the ground in the order of the list: elevation first, then slope, then aspect, so with all three on the later ones show most.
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
- **After each click** every switch, the renderer's strength for its layer and whether its legend can be seen all agree, for all three layers, and each legend is the layer's own, color for color.
- Seen to fail with every switch wired to the first layer, and with the stylesheet rule that hides a legend taken out.

For the aspect layer:

- **Slopes of known direction get their sector.** The hills are round, so they face every way. From above, flat ground and all eight sectors are among the compared pixels, and every one is within 8 steps of the model. Pixels within 4 degrees of the line between two sectors are left out.
- **The real tile fits**: half the compared pixels are within 4 steps.
- Seen to fail with east and north swapped in the layer.

## What is not built yet

- **Layers with files.** The contract in ADR 012 gives a layer its own texture per tile, fetched and thrown away with the tile. Nothing needs it until runs (M5) and snow (M6), and it is built with the first layer that does.
- **The real page with a layer on has not been looked at.** The test browser cannot show the page's own canvas, so the switches are tested on the panel and the layers on test frames. A person has to look at the two together.
- **Strength between off and on.** The contract takes any strength from 0 to 1 and the page offers only the two ends. A slider for each layer can come when a layer needs one.
- **The 45 degree and steeper band is not checked on a known slope.** The made-up hills stop at 41 degrees. The real tile has such ground and fits the model there, pixel by pixel less exactly.
- **The cost of several layers on a real GPU.** Not measured. One layer adds a comparison and a few multiplications a pixel.
