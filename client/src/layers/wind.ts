// The wind layer: how hard the wind blows and which way, from the hour's
// grid the conditions job publishes (ADR 029). The grid has three numbers
// at a sample: the wind's part to the east, its part to the north and the
// gust. The two parts are blended between samples first, and the speed
// and the direction are worked out from the blend. Blending speeds would
// be wrong: between a west wind and an east wind of the same strength the
// air is still, and the mean of their speeds says it is not.
//
// The ground is colored by the speed, and arrows point the way the wind
// blows. The wind is a weather model's, known to 3 km. The layer blends
// between samples 500 m apart and claims nothing finer, and its note on
// the page says whose wind it is.

import type { Layer } from "./layer";

/** The speeds, in meters a second, of the layer's colors. Also in test/shade.mjs. */
const STOPS = [2, 5, 10, 15, 20, 30] as const;
/**
 * The colors at those speeds, in linear light: pale green through yellow
 * and orange to dark red and plum. None is a blue, which is the snow's.
 * Also in test/shade.mjs.
 */
const COLORS = [
  [0.72, 0.85, 0.74],
  [0.3, 0.68, 0.42],
  [0.78, 0.74, 0.12],
  [0.9, 0.42, 0.04],
  [0.7, 0.08, 0.08],
  [0.38, 0.03, 0.3],
] as const;
/** Wind slower than this, in meters a second, is not drawn at all and has no arrow. Also in test/shade.mjs. */
const CALM = 0.5;
/** How much of the color covers the ground's own. The rest lets the ground's tint through. */
const COVER = 0.75;
/**
 * A stored part is tenths of a meter a second plus this, so that a wind
 * to the west or the south is still a whole number above 0 (ADR 029).
 */
const STORED_ZERO = 30_000;
const STORED_STEP = 0.1;
/**
 * An arrow stands in the middle of every square of this many samples a
 * side: 1.5 km on the real grid, half a cell of the model. Also in
 * test/shade.mjs, as are the three numbers after it.
 */
const ARROW_EVERY = 3;
/**
 * Ground further from the camera than this many squares has arrows twice
 * as far apart and twice as long, and again at twice that distance, up to
 * eight times. An arrow is then never much shorter than 20 pixels.
 */
const ARROW_FAR = 26;
/** How many times the squares double. */
const ARROW_LEVELS = 4;
/** The arrows' color in linear light, and how much of it covers what is beneath. */
const ARROW_COLOR = [0.02, 0.03, 0.05] as const;
const ARROW_COVER = 0.9;
/**
 * The arrow's shape, in parts of its square's side: half its length, half
 * the width of its shaft, the length of its head and half the head's
 * width where it meets the shaft.
 */
const ARROW_SHAPE = { half: 0.38, shaft: 0.035, head: 0.28, barb: 0.15 } as const;

function css(linear: readonly number[]): string {
  const encode = (value: number) =>
    Math.round(255 * (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055));
  return `rgb(${linear.map(encode).join(" ")})`;
}

/** 5 as "11 mph (5 m/s)": the forecast's unit first, the grid's own beside it. */
function speedLabel(metersPerSecond: number): string {
  return `${Math.round(metersPerSecond * 2.23694)} mph (${metersPerSecond} m/s)`;
}

export const wind: Layer = {
  id: "wind",
  title: "Wind",
  stage: "ground",
  grid: true,
  legend: STOPS.map((stop, index) => ({
    color: css(COLORS[index] ?? COLORS[0]),
    label: speedLabel(stop) + (index === STOPS.length - 1 ? " and stronger" : ""),
  })),
  note:
    "Arrows point the way the wind blows. This is the wind 10 m above the ground in NOAA's " +
    "HRRR weather model, whose cells are 3 km wide. Summits and ridges blow harder than it " +
    "says, and trees are calmer.",
  values: () => [...STOPS, CALM, COVER, STORED_ZERO, STORED_STEP, ARROW_EVERY, ARROW_FAR],
  wgsl: /* wgsl */ `
const layer_wind_arrow_color = vec3f(${ARROW_COLOR.join(", ")});

// The wind at a place on the map: in xy its parts to the east and to the
// north in meters a second, blended between the samples around the
// place, and in z how much of that blend had a value.
fn layer_wind_at(values: LayerValues, place: vec2f) -> vec3f {
  let blend = grid_blend_at(layer_wind_grid, values, place);
  return vec3f((blend.numbers.xy - values.values[2].x) * values.values[2].y, blend.valued);
}

// How much of a pixel an arrow covers, from 0 to 1. offset is from the
// arrow's middle to the pixel in meters, toward the unit vector the arrow
// points along, reach the side of the arrow's square in meters, and pixel
// the meters of ground the pixel spans, so that the arrow's edge is
// softened over one pixel at any distance.
fn layer_wind_arrow(offset: vec2f, toward: vec2f, reach: f32, pixel: f32) -> f32 {
  let along = dot(offset, toward) / reach;
  let across = abs(dot(offset, vec2f(-toward.y, toward.x))) / reach;
  let neck = ${ARROW_SHAPE.half} - ${ARROW_SHAPE.head};
  let shaft = max(across - ${ARROW_SHAPE.shaft}, max(-${ARROW_SHAPE.half} - along, along - neck));
  let head = max(
    across - ${ARROW_SHAPE.barb} * (${ARROW_SHAPE.half} - along) / ${ARROW_SHAPE.head},
    neck - along,
  );
  return clamp(0.5 - min(shaft, head) * reach / pixel, 0.0, 1.0);
}

fn layer_wind(surface: Surface, values: LayerValues) -> vec4f {
  // How much ground the pixel spans. Asked before anything is decided
  // pixel by pixel, as the shading language requires of a rate of change.
  let pixel = max(length(fwidth(surface.world.xy)) * 0.7071, 1e-3);
  var colors = array<vec3f, ${COLORS.length}>(
${COLORS.map((color) => `    vec3f(${color.join(", ")}),`).join("\n")}
  );
  var stops = array<f32, ${STOPS.length}>(
    values.values[0].x, values.values[0].y, values.values[0].z,
    values.values[0].w, values.values[1].x, values.values[1].y,
  );
  let calm = values.values[1].z;
  let here = layer_wind_at(values, surface.world.xy);
  // The speed of the blended parts, and never a blend of speeds.
  let speed = length(here.xy);
  var color = colors[0];
  for (var above = 1; above < ${STOPS.length}; above++) {
    let along = clamp((speed - stops[above - 1]) / (stops[above] - stops[above - 1]), 0.0, 1.0);
    color = mix(color, colors[above], along);
  }
  // A light wind comes in gradually from nothing to the first color.
  let cover = clamp((speed - calm) / (stops[0] - calm), 0.0, 1.0) * values.values[1].w;

  // The arrows. Squares of the grid, counted from its north-west sample,
  // each with an arrow in its middle that shows the wind there. Far from
  // the camera the squares are 2, 4 and 8 times the side. Which size a
  // square is drawn at is decided by how far its own middle is, so every
  // pixel of an arrow decides alike and no arrow is cut in two where the
  // size changes.
  let side = values.strength.w * values.values[2].z;
  let level_height = 0.5 * (tile.height_range.x + tile.height_range.y);
  var arrow = 0.0;
  for (var level = 0; level < ${ARROW_LEVELS}; level++) {
    let reach = side * exp2(f32(level));
    if (reach <= 0.0) { break; }
    let square = floor(
      vec2f(surface.world.x - values.strength.y, values.strength.z - surface.world.y) / reach,
    );
    let middle = vec2f(
      values.strength.y + (square.x + 0.5) * reach,
      values.strength.z - (square.y + 0.5) * reach,
    );
    let away = distance(frame.eye, vec3f(middle, level_height));
    let wanted = clamp(ceil(log2(max(away, 1e-3) / (side * values.values[2].w))), 0.0, ${ARROW_LEVELS - 1}.0);
    if (wanted != f32(level)) { continue; }
    let there = layer_wind_at(values, middle);
    let blowing = length(there.xy);
    // No arrow in still air, nor where the middle is off the grid or in a gap.
    if (there.z < 0.5 || blowing <= calm) { continue; }
    arrow = max(arrow, layer_wind_arrow(surface.world.xy - middle, there.xy / blowing, reach, pixel));
  }
  return vec4f(
    mix(color, layer_wind_arrow_color, arrow),
    mix(cover, ${ARROW_COVER}, arrow) * here.z,
  );
}
`,
};
