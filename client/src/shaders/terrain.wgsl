// One terrain tile: a flat grid of vertices lifted to the ground height read
// from a heightmap texture. World space is X east, Y north, Z up, in meters.
// A frame draws many tiles with this one shader, each with its own Tile block.

struct Frame {
  view_projection: mat4x4f,
  // Unit vector from the ground toward the sun.
  sun_direction: vec3f,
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
  // How far the skirt hangs below the tile's edge, in meters. 0 for no skirt.
  skirt: f32,
}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(1) @binding(0) var<uniform> tile: Tile;
@group(1) @binding(1) var heightmap: texture_2d<f32>;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) height: f32,
  // How fast the ground rises toward the east (x) and toward the north (y),
  // in meters per meter.
  @location(1) gradient: vec2f,
  // 1 where the sample has data and 0 where it has none.
  @location(2) has_data: f32,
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

// There is no vertex buffer, so the index buffer alone describes the mesh.
@vertex
fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  let size = i32(tile.size);
  let sample = sample_of(i32(index), size);
  let on_skirt = i32(index) >= size * size;
  let stored = height_at(sample);
  let here = has_data(stored);
  // A vertex with no data still needs a finite position. Its triangles are
  // thrown away in the fragment shader.
  let height = select(tile.height_range.x, stored, here);
  // Rows run north to south, so Y falls as the row number grows. A skirt
  // vertex hangs straight below its edge sample.
  let world = vec3f(
    tile.north_west.x + f32(sample.x) * tile.spacing,
    tile.north_west.y - f32(sample.y) * tile.spacing,
    height - select(0.0, tile.skirt, on_skirt),
  );

  // The slope at a sample is the height difference between the neighbors on
  // either side, over the distance between them. On the tile's edge, or
  // beside a sample with no data, there is no neighbor on that side, so the
  // sample itself stands in and the distance is one step instead of two.
  var west = max(sample.x - 1, 0);
  var east = min(sample.x + 1, size - 1);
  var north = max(sample.y - 1, 0);
  var south = min(sample.y + 1, size - 1);
  if (!has_data(height_at(vec2i(west, sample.y)))) { west = sample.x; }
  if (!has_data(height_at(vec2i(east, sample.y)))) { east = sample.x; }
  if (!has_data(height_at(vec2i(sample.x, north)))) { north = sample.y; }
  if (!has_data(height_at(vec2i(sample.x, south)))) { south = sample.y; }
  let rise_east = height_at(vec2i(east, sample.y)) - height_at(vec2i(west, sample.y));
  let rise_north = height_at(vec2i(sample.x, north)) - height_at(vec2i(sample.x, south));

  var out: VertexOut;
  out.position = frame.view_projection * vec4f(world, 1.0);
  // A skirt is colored as the edge above it, so it reads as more of the
  // same ground and not as a wall.
  out.height = height;
  out.gradient = vec2f(
    rise_east / (f32(max(east - west, 1)) * tile.spacing),
    rise_north / (f32(max(south - north, 1)) * tile.spacing),
  );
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

  // The surface normal follows from the gradient: it leans away from uphill.
  let normal = normalize(vec3f(-in.gradient, 1.0));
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
