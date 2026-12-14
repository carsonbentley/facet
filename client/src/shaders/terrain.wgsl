// One terrain tile: a flat grid of vertices lifted to the ground height read
// from a heightmap texture. World space is X east, Y north, Z up, in meters.

struct Frame {
  view_projection: mat4x4f,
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
}

// There is no vertex buffer. Vertex n is the heightmap sample at
// (n % size, n / size), so the index buffer alone describes the mesh.
@vertex
fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  let sample = vec2u(index % tile.size, index / tile.size);
  let height = textureLoad(heightmap, sample, 0).r;
  // Rows run north to south, so Y falls as the row number grows.
  let world = vec3f(
    tile.north_west.x + f32(sample.x) * tile.spacing,
    tile.north_west.y - f32(sample.y) * tile.spacing,
    height,
  );

  var out: VertexOut;
  out.position = frame.view_projection * vec4f(world, 1.0);
  out.height = height;
  return out;
}

const LOW_COLOR = vec3f(0.16, 0.27, 0.36);
const HIGH_COLOR = vec3f(0.93, 0.96, 1.0);
const CONTOUR_INTERVAL = 50.0;

// Placeholder shading until lighting lands: color by height, with a contour
// line every 50 m so the shape reads without shadows.
@fragment
fn fs(in: VertexOut) -> @location(0) vec4f {
  let span = max(tile.height_range.y - tile.height_range.x, 1.0);
  let t = clamp((in.height - tile.height_range.x) / span, 0.0, 1.0);
  var color = mix(LOW_COLOR, HIGH_COLOR, t);

  // Distance to the nearest contour, in pixels, so lines stay one pixel wide.
  let level = in.height / CONTOUR_INTERVAL;
  let pixels_from_line = abs(fract(level - 0.5) - 0.5) / max(fwidth(level), 1e-6);
  let line = 1.0 - clamp(pixels_from_line, 0.0, 1.0);
  color = mix(color, color * 0.5, line * 0.7);

  return vec4f(color, 1.0);
}
