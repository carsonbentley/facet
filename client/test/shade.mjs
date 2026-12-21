// The shading model, worked out on the CPU: what color a patch of ground
// should be drawn, given its height, its slope and where the sun is. The
// render test compares this with the pixels the shader produced. The numbers
// are the ones documented in docs/architecture/overview.md, so a change to
// the look has to be made in three places on purpose.

const LOW_COLOR = [0.42, 0.52, 0.62];
const HIGH_COLOR = [0.94, 0.96, 0.98];
const SUN_LIGHT = 0.8;
const SKY_LIGHT = 0.2;
export const CONTOUR_INTERVAL = 50;
/** A wall that closes the ground's edge, in linear light. WALL_COLOR in terrain.wgsl. */
const WALL_LINEAR = [0.11, 0.14, 0.17];

/** Linear light (0 to 1) to an 8-bit sRGB value. */
function toSrgb8(linear) {
  const encoded = linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, encoded)) * 255);
}

/** The 8-bit color of a wall that closes the ground's edge: the same all over. */
export const WALL_COLOR = WALL_LINEAR.map(toSrgb8);

/**
 * The 8-bit color of ground at `height` whose surface rises by `gradient`
 * (meters per meter toward east and toward north), away from contour lines.
 */
export function shade(terrain, height, gradient, sunDirection, layers = {}) {
  const span = Math.max(terrain.maxHeight - terrain.minHeight, 1);
  const t = Math.min(1, Math.max(0, (height - terrain.minHeight) / span));
  let ground = LOW_COLOR.map((low, channel) => low + (HIGH_COLOR[channel] - low) * t);
  // Layers that color the ground are laid over it before the light, in the
  // order of src/layers/index.ts, each as strongly as it is switched on
  // (ADR 012).
  const lay = (color, cover) => {
    ground = ground.map((value, channel) => value + (color[channel] - value) * cover);
  };
  if ((layers.elevation ?? 0) > 0) lay(elevationColor(height), layers.elevation);
  if (layers.snow_depth && layers.snow_depth.strength > 0) {
    const { strength, depth, valued } = layers.snow_depth;
    lay(snowColor(depth), snowCover(depth) * valued * strength);
  }
  if ((layers.slope ?? 0) > 0) {
    const band = slopeBand(slopeDegrees(gradient));
    if (band >= 0) lay(SLOPE_COLORS[band], SLOPE_COVER * layers.slope);
  }
  if ((layers.aspect ?? 0) > 0) {
    const sector = aspectSector(gradient);
    if (sector >= 0) lay(ASPECT_COLORS[sector], ASPECT_COVER * layers.aspect);
  }

  const length = Math.hypot(gradient[0], gradient[1], 1);
  const normal = [-gradient[0] / length, -gradient[1] / length, 1 / length];
  const facing =
    normal[0] * sunDirection[0] + normal[1] * sunDirection[1] + normal[2] * sunDirection[2];
  const light = SUN_LIGHT * Math.max(facing, 0) + SKY_LIGHT * (0.5 + 0.5 * normal[2]);

  return ground.map((value) => toSrgb8(value * light));
}

/** Where the elevation layer's colors start and end, in meters. Also in src/layers/elevation.ts. */
const ELEVATION_LOW = 1200;
const ELEVATION_HIGH = 3600;
/** Its colors from the low end to the high, evenly spaced, in linear light. */
const ELEVATION_STOPS = [
  [0.13, 0.24, 0.1],
  [0.45, 0.42, 0.18],
  [0.4, 0.24, 0.13],
  [0.45, 0.43, 0.42],
  [0.95, 0.95, 0.95],
];

/** The elevation layer's color for ground at `height`, in linear light. */
export function elevationColor(height) {
  const last = ELEVATION_STOPS.length - 1;
  const share = (height - ELEVATION_LOW) / (ELEVATION_HIGH - ELEVATION_LOW);
  const along = Math.min(1, Math.max(0, share)) * last;
  const below = Math.min(Math.floor(along), last - 1);
  return ELEVATION_STOPS[below].map(
    (low, channel) => low + (ELEVATION_STOPS[below + 1][channel] - low) * (along - below),
  );
}

/** The depths, in millimeters, of the snow depth layer's colors. Also in src/layers/snow-depth.ts. */
export const SNOW_STOPS = [100, 500, 1000, 1500, 2000, 3000];
/** Its colors at those depths, in linear light. */
const SNOW_COLORS = [
  [0.78, 0.9, 0.95],
  [0.42, 0.72, 0.88],
  [0.16, 0.48, 0.78],
  [0.1, 0.26, 0.62],
  [0.16, 0.1, 0.45],
  [0.3, 0.04, 0.36],
];
/** Snow shallower than this many millimeters is not drawn. */
export const SNOW_LEAST = 10;
const SNOW_COVER = 0.85;

/** The snow depth layer's color for `depth` millimeters of snow, in linear light. */
export function snowColor(depth) {
  let color = SNOW_COLORS[0];
  for (let above = 1; above < SNOW_STOPS.length; above++) {
    const span = SNOW_STOPS[above] - SNOW_STOPS[above - 1];
    const along = Math.min(1, Math.max(0, (depth - SNOW_STOPS[above - 1]) / span));
    color = color.map((value, channel) => value + (SNOW_COLORS[above][channel] - value) * along);
  }
  return color;
}

/** How much of that color covers the ground's own: none for no snow, rising to the layer's most at the first stop. */
export function snowCover(depth) {
  const thick = (depth - SNOW_LEAST) / (SNOW_STOPS[0] - SNOW_LEAST);
  return Math.min(1, Math.max(0, thick)) * SNOW_COVER;
}

/**
 * What a grid for the whole box says at a world position, as `grid_at` in
 * terrain.wgsl works it out: the value blended from the four samples
 * round the place, leaving out any with no value (null), and how much of
 * the blend had one. `grid` has `columns`, `rows`, `values` row by row
 * from the north-west, and its `west`, `north` and `spacing` in meters.
 */
export function gridAt(grid, x, y) {
  const column = (x - grid.west) / grid.spacing;
  const row = (grid.north - y) / grid.spacing;
  if (column < 0 || row < 0 || column > grid.columns - 1 || row > grid.rows - 1) {
    return { value: 0, valued: 0 };
  }
  const west = Math.min(Math.floor(column), Math.max(grid.columns - 2, 0));
  const north = Math.min(Math.floor(row), Math.max(grid.rows - 2, 0));
  let sum = 0;
  let valued = 0;
  for (const [east, south] of [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ]) {
    const stored = grid.values[(north + south) * grid.columns + west + east];
    const alongColumn = east ? column - west : 1 - (column - west);
    const alongRow = south ? row - north : 1 - (row - north);
    if (stored === null) continue;
    sum += stored * alongColumn * alongRow;
    valued += alongColumn * alongRow;
  }
  return { value: sum / Math.max(valued, 1e-6), valued };
}

/** Where each band of the slope layer starts, in degrees. Also in src/layers/slope.ts. */
export const SLOPE_BANDS = [30, 35, 45];
const SLOPE_COLORS = [
  [0.9, 0.72, 0.05],
  [0.85, 0.22, 0.03],
  [0.33, 0.05, 0.45],
];
const SLOPE_COVER = 0.8;

/** The slope angle, in degrees from level, of ground that rises by `gradient`. */
export function slopeDegrees(gradient) {
  return (Math.atan(Math.hypot(gradient[0], gradient[1])) * 180) / Math.PI;
}

/** Which band of the slope layer an angle is in: 0, 1 or 2, and -1 for ground under the first. */
export function slopeBand(degrees) {
  return SLOPE_BANDS.findLastIndex((start) => degrees >= start);
}

/** Ground under this many degrees is given no aspect. Also in src/layers/aspect.ts. */
export const ASPECT_FLAT = 5;
/** The aspect layer's colors from north clockwise, in linear light. */
const ASPECT_COLORS = [
  [0.05, 0.15, 0.6],
  [0.05, 0.4, 0.55],
  [0.1, 0.5, 0.2],
  [0.55, 0.6, 0.05],
  [0.85, 0.55, 0.03],
  [0.8, 0.2, 0.03],
  [0.6, 0.05, 0.3],
  [0.3, 0.08, 0.6],
];
const ASPECT_COVER = 0.7;

/** The way ground that rises by `gradient` faces: degrees clockwise from north, 0 to 360. Downhill. */
export function aspectDegrees(gradient) {
  return ((Math.atan2(-gradient[0], -gradient[1]) * 180) / Math.PI + 360) % 360;
}

/** Which of the eight sectors that is, 0 for north and on clockwise, and -1 for ground too flat to face anywhere. */
export function aspectSector(gradient) {
  if (slopeDegrees(gradient) < ASPECT_FLAT) return -1;
  return Math.round(aspectDegrees(gradient) / 45) % 8;
}
