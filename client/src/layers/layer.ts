// The layer plug-in contract (ADR 012). A layer is a color laid over the
// ground: slope, aspect, elevation, and later snow, wind and runs. The
// terrain renderer knows nothing about any one of them. It is given a list
// of layers when it is made, joins each layer's piece of shader to its own
// once, and calls them in order for every pixel. Switching a layer on or
// off afterwards is a change of one number.

/** One line of a layer's legend: a color it draws and what that color means. */
export interface LegendEntry {
  /** A CSS color. */
  color: string;
  label: string;
}

/** How many numbers of its own a layer can hand its shader each frame: four `vec4f`. */
export const LAYER_VALUES = 16;

export interface Layer {
  /**
   * Names the layer in code and in its shader. Small letters, digits and
   * underscores, starting with a letter.
   */
  id: string;
  /** The layer's name on the page. */
  title: string;
  /** The colors the layer draws and what each means. The page's legend is made from it. */
  legend: readonly LegendEntry[];
  /**
   * What a reader should know about the layer that no color says: whose
   * the numbers are and how far to trust them. Shown under the legend.
   */
  note?: string;
  /**
   * Where the layer's color goes. "ground" replaces the ground's own color
   * before it is lit, so the sun still shades it. "ink" is laid over the
   * lit ground and looks the same in shadow.
   */
  stage: "ground" | "ink";
  /**
   * The layer's piece of shader, in WGSL. It defines
   *
   *     fn layer_<id>(surface: Surface, values: LayerValues) -> vec4f
   *
   * which returns a color in linear light and, in `a`, how much of it to
   * lay over what is beneath: 0 for none, 1 to cover it. `Surface` and
   * `LayerValues` are in terrain.wgsl. Anything else the piece defines has
   * a name that starts with `layer_<id>_`, so two layers cannot collide.
   */
  wgsl: string;
  /**
   * The layer's own numbers for this frame, at most LAYER_VALUES of them:
   * `values.values[0].x` in the shader is the first. Left out, they are 0.
   */
  values?(): ArrayLike<number>;
  /**
   * True if the layer has a picture of its own for each tile: runs and
   * lifts, and later snow and wind. The shader then has
   *
   *     layer_<id>_picture: texture_2d<f32>
   *
   * for the tile being drawn, and the layer's piece reads it with
   * `picture_at(layer_<id>_picture, surface)` from terrain.wgsl. A tile is
   * given its picture with `paint` (TerrainTile in terrain/renderer.ts). A
   * tile that was given none has a clear one, so the layer adds nothing
   * there.
   */
  picture?: boolean;
  /**
   * True if the layer has a grid for the whole box at one moment: snow
   * depth, and later wind (ADR 028). The shader then has
   *
   *     layer_<id>_grid: texture_2d<u32>
   *
   * one small texture of whole numbers for every tile alike, and the
   * layer's piece reads it with `grid_at(layer_<id>_grid, values, surface)`
   * from terrain.wgsl, which finds the pixel's place in the box and blends
   * the four samples around it. A grid with more than one number at a
   * sample, such as wind's, is read with
   * `grid_blend_at(layer_<id>_grid, values, place)`, which blends each
   * number by itself at any place on the map. The renderer is given the
   * grid with `setGrid` (LayerControls in terrain/renderer.ts). Until it
   * is given one, no place has a value and the layer adds nothing.
   */
  grid?: boolean;
}

/** Bytes of one `LayerValues` in the shader: its strength and four `vec4f`. */
export const LAYER_BLOCK_BYTES = 16 + LAYER_VALUES * 4;

const DECLARATIONS = "// LAYERS: declarations";
const STAGES = { ground: "// LAYERS: ground", ink: "// LAYERS: ink" } as const;

/** Where the layers' pictures of a tile start among the tile's bindings, after its horizon map. */
export const FIRST_PICTURE_BINDING = 4;
/** Where the layers' grids for the whole box start among the frame's bindings. */
export const FIRST_GRID_BINDING = 3;

/** A shader put together from the terrain's and the layers'. */
export interface ComposedShader {
  code: string;
  /** The layers that have a picture for each tile, and where the tile's bind group holds each. */
  pictures: { id: string; binding: number }[];
  /** The layers that have a grid for the whole box, and where the frame's bind group holds each. */
  grids: { id: string; binding: number }[];
  /** Which lines of `code` each layer wrote, counted from 1, to name a layer in a compiler message. */
  lines: { id: string; from: number; to: number }[];
}

/**
 * Joins the layers' pieces of shader to the terrain shader. `base` marks
 * where they go with three comments: one for what the layers declare, and
 * one in the fragment shader for each stage. With no layers the result is
 * `base` as it is.
 */
export function composeShader(base: string, layers: readonly Layer[]): ComposedShader {
  const seen = new Set<string>();
  for (const { id, wgsl, picture, grid } of layers) {
    if (!/^[a-z][a-z0-9_]*$/.test(id)) throw new Error(`"${id}" cannot name a layer`);
    if (seen.has(id)) throw new Error(`two layers are named "${id}"`);
    seen.add(id);
    if (!wgsl.includes(`fn layer_${id}(`)) {
      throw new Error(`layer "${id}" does not define fn layer_${id}`);
    }
    // A picture nothing reads is left out of the pipeline's layout, and
    // every tile's bind group would then be refused.
    if (picture && !wgsl.includes(`layer_${id}_picture`)) {
      throw new Error(`layer "${id}" has a picture and does not read layer_${id}_picture`);
    }
    // The same holds for a grid and the frame's bind group.
    if (grid && !wgsl.includes(`layer_${id}_grid`)) {
      throw new Error(`layer "${id}" has a grid and does not read layer_${id}_grid`);
    }
  }
  for (const marker of [DECLARATIONS, ...Object.values(STAGES)]) {
    if (base.split(marker).length !== 2) throw new Error(`the shader needs one "${marker}"`);
  }
  if (layers.length === 0) return { code: base, lines: [], pictures: [], grids: [] };

  const call = ({ id, stage }: Layer, index: number) => {
    const over = stage === "ground" ? "ground" : "color";
    return [
      `  if (layers[${index}].strength.x > 0.0) {`,
      `    let laid = layer_${id}(surface, layers[${index}]);`,
      `    ${over} = mix(${over}, laid.rgb, clamp(laid.a * layers[${index}].strength.x, 0.0, 1.0));`,
      `  }`,
    ].join("\n");
  };
  const calls = (stage: Layer["stage"]) =>
    layers
      .map((layer, index) => (layer.stage === stage ? call(layer, index) : ""))
      .filter((text) => text !== "")
      .join("\n");

  const [before = "", after = ""] = base.split(DECLARATIONS);
  const lines: ComposedShader["lines"] = [];
  let declared = `@group(0) @binding(2) var<uniform> layers: array<LayerValues, ${layers.length}>;\n`;
  const pictures = layers
    .filter((layer) => layer.picture)
    .map(({ id }, index) => ({ id, binding: FIRST_PICTURE_BINDING + index }));
  for (const { id, binding } of pictures) {
    declared += `@group(1) @binding(${binding}) var layer_${id}_picture: texture_2d<f32>;\n`;
  }
  const grids = layers
    .filter((layer) => layer.grid)
    .map(({ id }, index) => ({ id, binding: FIRST_GRID_BINDING + index }));
  for (const { id, binding } of grids) {
    declared += `@group(0) @binding(${binding}) var layer_${id}_grid: texture_2d<u32>;\n`;
  }
  let line = before.split("\n").length + 1 + pictures.length + grids.length;
  for (const { id, wgsl } of layers) {
    const piece = wgsl.trim();
    const length = piece.split("\n").length;
    lines.push({ id, from: line, to: line + length - 1 });
    declared += piece + "\n";
    line += length;
  }
  const code = (before + declared + after)
    .replace(STAGES.ground, calls("ground"))
    .replace(STAGES.ink, calls("ink"));
  return { code, lines, pictures, grids };
}

/** The layer that wrote a line of a composed shader, if one did. */
export function layerAtLine(shader: ComposedShader, line: number): string | undefined {
  return shader.lines.find(({ from, to }) => line >= from && line <= to)?.id;
}
