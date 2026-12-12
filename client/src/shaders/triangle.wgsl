// One triangle in world space (X east, Y north, Z up, meters), seen through
// the camera. The corners are generated from the vertex index, so there are
// still no vertex buffers. It tilts up to the north like a single slope.

struct Frame {
  view_projection: mat4x4f,
}

@group(0) @binding(0) var<uniform> frame: Frame;

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec3f,
}

@vertex
fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  var positions = array<vec3f, 3>(
    vec3f(0.0, 700.0, 400.0),
    vec3f(-800.0, -500.0, 0.0),
    vec3f(800.0, -500.0, 0.0),
  );
  var colors = array<vec3f, 3>(
    vec3f(0.95, 0.97, 1.0),
    vec3f(0.25, 0.55, 0.95),
    vec3f(0.10, 0.25, 0.55),
  );

  var out: VertexOut;
  out.position = frame.view_projection * vec4f(positions[index], 1.0);
  out.color = colors[index];
  return out;
}

@fragment
fn fs(in: VertexOut) -> @location(0) vec4f {
  return vec4f(in.color, 1.0);
}
