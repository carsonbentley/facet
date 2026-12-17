# Layers

A layer is a color laid over the ground: elevation now, slope and aspect next, then runs, snow and wind. This page describes how the renderer draws any number of them without knowing what they are. The decision and the options turned down are in [ADR 012](../../adr/012-layer-plug-in-contract.md).

## In short

- **A layer is one file.** It declares a name and a legend, one shader function, and a few numbers. `client/src/layers/elevation.ts` is the whole elevation layer, about 50 lines.
- **The renderer joins the layers' shader functions to its own once, when the page starts.** There is one pipeline and the ground is drawn once, however many layers are on.
- **On and off is one number per layer.** Nothing is rebuilt. With every layer off, the frame is bit for bit the one drawn before layers existed, and a test checks it.
- **Only the elevation layer exists so far, and the page has no switch for it yet.** It can be turned on from the tests. The switches and the legend are [issue 107](https://github.com/carsonbentley/facet/issues/107).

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

## How it is tested

`client/test/layers.test.mjs` draws frames in the test browser with the layer on. `client/test/shade.mjs`, the CPU copy of the shading, has a copy of the layer's colors.

- **The shader the page's layers make compiles**, and every layer has a title and a legend.
- **A mistake in a layer is reported with the layer's name.** A layer whose function uses a name that does not exist is added, and every message starts with that layer.
- **The colors are the model's.** On the made-up hills every compared pixel is within 8 steps of 255. On the real tile at Alta half the pixels are within 3, at full strength and at half strength, and the same frame does not fit the model at the other strength.
- **Off is off.** A frame drawn after the layer has been on and off again is byte for byte the frame drawn before.

Each check was seen to fail with the code broken: with the layer's lowest height moved by 300 m, and with the two stages swapped.

## What is not built yet

- **Layers with files.** The contract in ADR 012 gives a layer its own texture per tile, fetched and thrown away with the tile. Nothing needs it until runs (M5) and snow (M6), and it is built with the first layer that does.
- **Switches and the legend on the page** ([issue 107](https://github.com/carsonbentley/facet/issues/107)). Until then no layer can be seen on the live page.
- **Slope and aspect** ([issues 105](https://github.com/carsonbentley/facet/issues/105) and [106](https://github.com/carsonbentley/facet/issues/106)). They are the test of the contract: both must go in as one file and one line each, with the terrain shader and the renderer untouched.
- **The cost of several layers on a real GPU.** Not measured. One layer adds a comparison and a few multiplications a pixel.
