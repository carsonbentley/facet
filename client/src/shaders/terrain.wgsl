// One terrain tile: a flat grid of vertices lifted to the ground height read
// from a heightmap texture. World space is X east, Y north, Z up, in meters.
// A frame draws many tiles with this one shader, each with its own Tile block.

struct Frame {
  view_projection: mat4x4f,
  // Unit vector from the ground toward the sun.
  sun_direction: vec3f,
  // The camera position in world space.
  eye: vec3f,
  // One over the distance at which a 1 m grid cell is as wide on screen as
  // selection allows. A tile is fine enough from `spacing` times that
  // distance on. 0 turns morphing off: every point is then at 0 bands.
  inverse_full_detail_distance: f32,
}

struct Tile {
  // World position of the heightmap's north-west sample.
  north_west: vec2f,
  // Meters between neighboring samples.
  spacing: f32,
  // Samples along each side of the heightmap.
  size: u32,
  // The heights that get the lowest and highest ground color. Tiles drawn
  // together share one range, so a height is the same color in all of them.
  height_range: vec2f,
  // How far the skirt hangs below the tile's edge where the tile's own
  // samples are drawn, in meters. 0 for no skirt.
  skirt: f32,
}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(1) @binding(0) var<uniform> tile: Tile;
@group(1) @binding(1) var heightmap: texture_2d<f32>;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) height: f32,
  // Where the point is in the tile, counted in samples east and south of
  // the north-west one.
  @location(1) grid: vec2f,
  // How far the point is from the camera, in bands. See `bands_at`.
  @location(2) bands: f32,
  // 1 where the sample has data and 0 where it has none.
  @location(3) has_data: f32,
}

// A sample with no data is uploaded as this height (NO_DATA_HEIGHT in
// renderer.ts). Anything below the limit is read as "nothing here".
const NO_DATA_LIMIT = -50000.0;

fn height_at(sample: vec2i) -> f32 {
  return textureLoad(heightmap, sample, 0).r;
}

fn has_data(height: f32) -> bool {
  return height > NO_DATA_LIMIT;
}

// The sample a vertex stands on. Vertex n of the first size * size is the
// sample at (n % size, n / size). After those come four runs of `size`
// skirt vertices, one run per edge in the order north, east, south, west,
// each standing on an edge sample.
fn sample_of(index: i32, size: i32) -> vec2i {
  let skirt_index = index - size * size;
  if (skirt_index < 0) {
    return vec2i(index % size, index / size);
  }
  let along = skirt_index % size;
  switch (skirt_index / size) {
    case 0: { return vec2i(along, 0); }
    case 1: { return vec2i(size - 1, along); }
    case 2: { return vec2i(along, size - 1); }
    default: { return vec2i(0, along); }
  }
}

// Level of detail by distance.
//
// What is drawn at a point depends on how far the point is from the camera
// and not on which tile draws it: near the camera the tile's own samples,
// and farther away the shape and the slopes of the next coarser levels,
// changing from each to the next over the far part of its band. A tile and
// the four finer tiles that replace it therefore draw the same ground at
// the moment they are swapped, and neighbors of different levels agree
// along the edge they share. See docs/architecture/renderer/streaming.md.

// Where in each band the ground starts to change into the next coarser
// level. Also in docs/architecture/renderer/streaming.md and test/morph.mjs.
const MORPH_START = 1.5;

// Distance in bands: 1 where this tile's cells are as wide on screen as
// selection allows, 2 where the next coarser level's are, 4 for the level
// after that. 0 when morphing is off.
fn bands_at(world: vec3f) -> f32 {
  return length(world - frame.eye) / tile.spacing * frame.inverse_full_detail_distance;
}

struct Morph {
  // How many levels coarser than the tile the ground is here: its samples
  // are 2^level of the tile's samples apart.
  level: u32,
  // How far it has changed into the level after that, from 0 to 1.
  t: f32,
}

fn morph_at(bands: f32, size: i32) -> Morph {
  // A coarser level keeps every 2nd, 4th, 8th sample. Its grid has to fit
  // the tile, so the levels end where the step no longer divides the side.
  let coarsest = countTrailingZeros(u32(size - 1));
  let level = min(u32(floor(log2(max(bands, 1.0)))), coarsest);
  let within = bands / exp2(f32(level));
  let t = clamp((within - MORPH_START) / (2.0 - MORPH_START), 0.0, 1.0);
  return Morph(level, select(t, 0.0, level == coarsest));
}

// The samples a level's morph is worked out from: the three corners of the
// flat triangle that a tile `step` samples coarser draws over a point, and
// how much each counts there. Each cell is split along the south-west to
// north-east diagonal, as the index buffer splits it.
struct Corners {
  samples: array<vec2i, 3>,
  weights: vec3f,
}

fn corners_at(grid: vec2f, step: i32, size: i32) -> Corners {
  // A point on the tile's south or east edge belongs to the last cell.
  let cell = clamp(vec2i(floor(grid / f32(step))) * step, vec2i(0), vec2i(size - 1 - step));
  let east = (grid.x - f32(cell.x)) / f32(step);
  let south = (grid.y - f32(cell.y)) / f32(step);
  let north_east = cell + vec2i(step, 0);
  let south_west = cell + vec2i(0, step);
  if (east + south <= 1.0) {
    return Corners(
      array(cell, north_east, south_west),
      vec3f(1.0 - east - south, east, south),
    );
  }
  return Corners(
    array(cell + vec2i(step, step), south_west, north_east),
    vec3f(east + south - 1.0, 1.0 - east, 1.0 - south),
  );
}

// Height and whether there is ground: x is the height, y is 1 or 0.
fn coarse_height(sample: vec2i, step: i32, size: i32) -> vec2f {
  let corners = corners_at(vec2f(sample), step, size);
  var height = 0.0;
  var present = 1.0;
  for (var i = 0; i < 3; i++) {
    let weight = corners.weights[i];
    let stored = height_at(corners.samples[i]);
    // A corner with no data spoils the triangle, as it makes the coarser
    // tile leave the triangle out.
    if (weight > 0.0) {
      height += weight * stored;
      if (!has_data(stored)) { present = 0.0; }
    }
  }
  return vec2f(height, present);
}

// The slope at a sample of the grid `step` samples coarser: how fast the
// ground rises toward the east (x) and the north (y), in meters per meter.
// It is the height difference between the neighbors on either side, over
// the distance between them. On the tile's edge, or beside a sample with
// no data, there is no neighbor on that side, so the sample itself stands
// in and the distance is one step instead of two.
fn sample_gradient(sample: vec2i, step: i32, size: i32) -> vec2f {
  let stored = height_at(sample);
  var west = max(sample.x - step, 0);
  var east = min(sample.x + step, size - 1);
  var north = max(sample.y - step, 0);
  var south = min(sample.y + step, size - 1);
  var west_height = height_at(vec2i(west, sample.y));
  var east_height = height_at(vec2i(east, sample.y));
  var north_height = height_at(vec2i(sample.x, north));
  var south_height = height_at(vec2i(sample.x, south));
  if (!has_data(west_height)) { west = sample.x; west_height = stored; }
  if (!has_data(east_height)) { east = sample.x; east_height = stored; }
  if (!has_data(north_height)) { north = sample.y; north_height = stored; }
  if (!has_data(south_height)) { south = sample.y; south_height = stored; }
  return vec2f(
    (east_height - west_height) / (f32(max(east - west, 1)) * tile.spacing),
    (north_height - south_height) / (f32(max(south - north, 1)) * tile.spacing),
  );
}

// The slope at any point of the tile as a tile `step` samples coarser
// shades it: the slopes at the corners of its triangle, blended.
fn coarse_gradient(grid: vec2f, step: i32, size: i32) -> vec2f {
  let corners = corners_at(grid, step, size);
  var gradient = vec2f(0.0);
  for (var i = 0; i < 3; i++) {
    gradient += corners.weights[i] * sample_gradient(corners.samples[i], step, size);
  }
  return gradient;
}

// The step of the level after `level`, or the same step if there is none.
fn next_step(level: u32, size: i32) -> i32 {
  return min(i32(2u << level), size - 1);
}

// There is no vertex buffer, so the index buffer alone describes the mesh.
@vertex
fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  let size = i32(tile.size);
  let sample = sample_of(i32(index), size);
  let on_skirt = i32(index) >= size * size;
  // Rows run north to south, so Y falls as the row number grows.
  let place = vec2f(
    tile.north_west.x + f32(sample.x) * tile.spacing,
    tile.north_west.y - f32(sample.y) * tile.spacing,
  );
  let stored = height_at(sample);
  let bands = bands_at(vec3f(place, stored));
  let morph = morph_at(bands, size);
  let near = coarse_height(sample, i32(1u << morph.level), size);
  let far = coarse_height(sample, next_step(morph.level, size), size);
  let here = has_data(stored) && near.y > 0.0 && (morph.t <= 0.0 || far.y > 0.0);
  // A vertex with no data still needs a finite position. Its triangles are
  // thrown away in the fragment shader.
  let height = select(tile.height_range.x, mix(near.x, far.x, morph.t), here);
  // A skirt vertex hangs straight below its edge sample. The skirt is as
  // deep as the level drawn here needs, so it too is the same before and
  // after a tile is swapped: twice as deep for each level coarser.
  let skirt = tile.skirt * exp2(f32(morph.level)) * (1.0 + morph.t);
  let world = vec3f(place, height - select(0.0, skirt, on_skirt));

  var out: VertexOut;
  out.position = frame.view_projection * vec4f(world, 1.0);
  // A skirt is colored and lit as the edge above it, so it reads as more
  // of the same ground and not as a wall.
  out.height = height;
  out.grid = vec2f(sample);
  out.bands = bands;
  out.has_data = select(0.0, 1.0, here);
  return out;
}

// Colors and light are worked out in linear light and encoded for the
// screen at the end. Ground color runs from blue-gray at the low end of the
// tile's height range to near white at the high end.
const LOW_COLOR = vec3f(0.42, 0.52, 0.62);
const HIGH_COLOR = vec3f(0.94, 0.96, 0.98);
// Direct sunlight on a surface that faces the sun.
const SUN_LIGHT = 0.8;
// Light from the whole sky on level ground. A wall gets half of it, because
// it sees half the sky.
const SKY_LIGHT = 0.2;
const CONTOUR_INTERVAL = 50.0;

// Linear light to the sRGB encoding a display expects.
fn to_srgb(linear: vec3f) -> vec3f {
  let low = linear * 12.92;
  let high = 1.055 * pow(linear, vec3f(1.0 / 2.4)) - 0.055;
  return select(high, low, linear <= vec3f(0.0031308));
}

@fragment
fn fs(in: VertexOut) -> @location(0) vec4f {
  // A triangle with a corner on missing ground is not drawn at all: the
  // blended value is below 1 everywhere inside it.
  if (in.has_data < 0.9999) {
    discard;
  }

  let span = max(tile.height_range.y - tile.height_range.x, 1.0);
  let t = clamp((in.height - tile.height_range.x) / span, 0.0, 1.0);
  let ground = mix(LOW_COLOR, HIGH_COLOR, t);

  // The slope is worked out here and not at the vertices. A coarser level's
  // slopes come from samples that most of this tile's vertices do not stand
  // on, and a frame has far fewer pixels than vertices.
  let size = i32(tile.size);
  let morph = morph_at(in.bands, size);
  let gradient = mix(
    coarse_gradient(in.grid, i32(1u << morph.level), size),
    coarse_gradient(in.grid, next_step(morph.level, size), size),
    morph.t,
  );
  // The surface normal follows from the gradient: it leans away from uphill.
  let normal = normalize(vec3f(-gradient, 1.0));
  let sun = SUN_LIGHT * max(dot(normal, frame.sun_direction), 0.0);
  let sky = SKY_LIGHT * (0.5 + 0.5 * normal.z);
  var color = ground * (sun + sky);

  // Distance to the nearest contour, in pixels, so lines stay one pixel wide.
  let level = in.height / CONTOUR_INTERVAL;
  let pixels_from_line = abs(fract(level - 0.5) - 0.5) / max(fwidth(level), 1e-6);
  let line = 1.0 - clamp(pixels_from_line, 0.0, 1.0);
  color = mix(color, color * 0.4, line * 0.6);

  return vec4f(to_srgb(color), 1.0);
}
