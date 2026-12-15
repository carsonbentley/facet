// One terrain tile: a flat grid of vertices lifted to the ground height read
// from a heightmap texture. World space is X east, Y north, Z up, in meters.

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
  // Lowest and highest height in the tile, for coloring.
  height_range: vec2f,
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
}

fn height_at(sample: vec2i) -> f32 {
  return textureLoad(heightmap, sample, 0).r;
}

// There is no vertex buffer. Vertex n is the heightmap sample at
// (n % size, n / size), so the index buffer alone describes the mesh.
@vertex
fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  let size = i32(tile.size);
  let sample = vec2i(i32(index) % size, i32(index) / size);
  let height = height_at(sample);
  // Rows run north to south, so Y falls as the row number grows.
  let world = vec3f(
    tile.north_west.x + f32(sample.x) * tile.spacing,
    tile.north_west.y - f32(sample.y) * tile.spacing,
    height,
  );

  // The slope at a sample is the height difference between the neighbors on
  // either side, over the distance between them. On the tile's edge there is
  // no neighbor outside, so the sample itself stands in and the distance is
  // one step instead of two.
  let west = max(sample.x - 1, 0);
  let east = min(sample.x + 1, size - 1);
  let north = max(sample.y - 1, 0);
  let south = min(sample.y + 1, size - 1);
  let rise_east = height_at(vec2i(east, sample.y)) - height_at(vec2i(west, sample.y));
  let rise_north = height_at(vec2i(sample.x, north)) - height_at(vec2i(sample.x, south));

  var out: VertexOut;
  out.position = frame.view_projection * vec4f(world, 1.0);
  out.height = height;
  out.gradient = vec2f(
    rise_east / (f32(east - west) * tile.spacing),
    rise_north / (f32(south - north) * tile.spacing),
  );
  return out;
}

// Colors and light are worked out in linear light and encoded for the
// screen at the end. Ground color runs from blue-gray at the tile's lowest
// point to near white at its highest.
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
