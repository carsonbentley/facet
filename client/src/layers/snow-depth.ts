// The snow depth layer: how deep the snow lies, from the SNODAS grid the
// conditions job publishes each day (ADR 006). It is the first layer whose
// data is a grid for the whole box at one moment (ADR 028): one small
// texture, the same for every tile, read by a pixel's place on the map.
//
// The snow is known to about a kilometer. The layer blends between
// samples 500 m apart and claims nothing finer.

import type { Layer } from "./layer";

/** The depths, in millimeters of snow, of the layer's colors. Also in test/shade.mjs. */
const STOPS = [100, 500, 1000, 1500, 2000, 3000] as const;
/**
 * The colors at those depths, in linear light: pale ice through blue to
 * deep violet, lighter for less. Blue and not white, because bare high
 * ground is drawn pale already. Also in test/shade.mjs.
 */
const COLORS = [
  [0.78, 0.9, 0.95],
  [0.42, 0.72, 0.88],
  [0.16, 0.48, 0.78],
  [0.1, 0.26, 0.62],
  [0.16, 0.1, 0.45],
  [0.3, 0.04, 0.36],
] as const;
/** Snow shallower than this, in millimeters, is not drawn at all. Also in test/shade.mjs. */
const LEAST = 10;
/** How much of the color covers the ground's own. The rest lets the ground's tint through. */
const COVER = 0.85;

function css(linear: readonly number[]): string {
  const encode = (value: number) =>
    Math.round(255 * (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055));
  return `rgb(${linear.map(encode).join(" ")})`;
}

/** 500 as "50 cm", 1500 as "1.5 m". */
function depthLabel(millimeters: number): string {
  return millimeters < 1000 ? `${millimeters / 10} cm` : `${millimeters / 1000} m`;
}

export const snowDepth: Layer = {
  id: "snow_depth",
  title: "Snow depth",
  stage: "ground",
  grid: true,
  legend: STOPS.map((stop, index) => ({
    color: css(COLORS[index] ?? COLORS[0]),
    label: depthLabel(stop) + (index === STOPS.length - 1 ? " and deeper" : ""),
  })),
  values: () => [...STOPS, LEAST, COVER],
  wgsl: /* wgsl */ `
fn layer_snow_depth(surface: Surface, values: LayerValues) -> vec4f {
  var colors = array<vec3f, ${COLORS.length}>(
${COLORS.map((color) => `    vec3f(${color.join(", ")}),`).join("\n")}
  );
  var stops = array<f32, ${STOPS.length}>(
    values.values[0].x, values.values[0].y, values.values[0].z,
    values.values[0].w, values.values[1].x, values.values[1].y,
  );
  let least = values.values[1].z;
  // x: the depth in millimeters. y: how much of the place has a value.
  let snow = grid_at(layer_snow_depth_grid, values, surface);
  var color = colors[0];
  for (var above = 1; above < ${STOPS.length}; above++) {
    let along = clamp((snow.x - stops[above - 1]) / (stops[above] - stops[above - 1]), 0.0, 1.0);
    color = mix(color, colors[above], along);
  }
  // Thin snow comes in gradually from nothing to the first color.
  let thick = clamp((snow.x - least) / (stops[0] - least), 0.0, 1.0);
  return vec4f(color, thick * snow.y * values.values[1].w);
}
`,
};
