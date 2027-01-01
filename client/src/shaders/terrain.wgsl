// One terrain tile: a flat grid of vertices lifted to the ground height read
// from a heightmap texture. World space is X east, Y north, Z up, in meters.
// A frame draws many tiles with this one shader, each with its own Tile block.

struct Frame {
  view_projection: mat4x4f,
  // Unit vector from the ground toward the sun.
  sun_direction: vec3f,
  // How much of its light the sun gives: 1 by day, 0 once it is under the
  // horizon, when the sky alone lights the ground.
  sun_light: f32,
  // The camera position in world space.
  eye: vec3f,
  // One over the distance at which a 1 m grid cell is as wide on screen as
  // selection allows. A tile is fine enough from `spacing` times that
  // distance on. 0 turns morphing off: every point is then at 0 bands.
  inverse_full_detail_distance: f32,
  // The sun that casts shadows (ADR 015). x: where its bearing falls among
  // the directions of a horizon map, counted from the first, so 2.5 is
  // halfway between the third and the fourth. y: its height above level,
  // in degrees. z: 1 if cast shadows are drawn, 0 if not.
  shadow: vec4f,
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
  // A stored height in meters is base + stored * step: the height of a
  // stored 0, and the meters each whole number above it adds (ADR 010).
  base: f32,
  step: f32,
  // The least number of levels coarser than its own samples the tile is
  // drawn, however near the camera is. 0 except while a tile that arrived
  // late is eased in (src/terrain/ease.ts): it starts in the shape of the
  // tile it replaced, 1 for its parent, and comes down to 0 over a few
  // frames. The part after the point is how far into the next level.
  coarseness: f32,
  // Where the ground ends it is closed with a wall down to this height, so
  // that nobody sees under it: see `walls`.
  floor: f32,
  // Which walls the tile has. Bits 0 to 3: the tile's north, east, south
  // and west edge has no tile beside it in the pyramid, so its skirt is
  // the wall the next coarser tile draws there: see `vs`. Bit 4: inside
  // the tile, ground that has samples with no data beside it ends in a
  // wall too. 0 for none: the ground then just ends.
  walls: u32,
  // The ground past two of the tile's corners, in meters: BEYOND_COUNT
  // heights east of its north-east corner, along the line of its north
  // row, and then as many west of its south-west corner, along the line
  // of its south row, at 1, 2, 4 and so on samples from the corner. They
  // are edge samples of the tile across that corner. NO_DATA_HEIGHT where
  // there is no ground, or none is known. See `beyond_at`.
  beyond: array<vec4f, 5>,
  // The part of the tile's horizon map that lies over the tile. x and y:
  // where the tile's north-west sample is in the map, as shares of the
  // map's side east and south of its north-west place. z: the tile's side
  // as a share of the map's. A tile with a map of its own has 0, 0 and 1.
  // A tile of 1 m samples reads a sixteenth of the map of the 4 m tile
  // over it. See `sun_showing`.
  horizon: vec4f,
}

// How many heights the tile knows past each of those corners: enough for
// a tile of 513 samples a side, out to the far corner of the tile across.
const BEYOND_COUNT = 10;

const WALL_INSIDE = 16u;

@group(0) @binding(0) var<uniform> frame: Frame;
// Blends the four normals around a point. See `normal_at`. The layers'
// pictures are read with it as well.
@group(0) @binding(1) var normal_sampler: sampler;
@group(1) @binding(0) var<uniform> tile: Tile;
// The tile's heights as the 16-bit numbers its file holds.
@group(1) @binding(1) var heightmap: texture_2d<u32>;
// The tile's surface normals, worked out from its heights when it was
// loaded (src/terrain/normals.ts): one picture for each level of detail.
@group(1) @binding(2) var normals: texture_2d<f32>;
// The tile's horizon map (ADR 015, src/terrain/fhz1.ts): how high the
// skyline stands around each of a grid of places, in 23 directions. Four
// directions to a layer, one in each byte of a texel. A tile that has been
// given no map reads one place with a level skyline all round.
@group(1) @binding(3) var horizons: texture_2d_array<f32>;

// What a layer is told about the ground under a pixel (ADR 012). Height
// and normal are the ones drawn here, with the level of detail already
// applied, so a layer changes level as smoothly as the ground does.
struct Surface {
  // Meters east, north and up.
  world: vec3f,
  // Unit vector out of the ground.
  normal: vec3f,
  // Where the pixel is in its tile, in samples east and south of the
  // north-west one.
  grid: vec2f,
}

// What a layer is told about itself (src/layers/layer.ts).
struct LayerValues {
  // x: how strongly the layer is laid over the ground, 0 for off to 1.
  // For a layer with a grid for the whole box, y and z are the world
  // position of the grid's north-west sample, meters east and north, and
  // w the meters between its samples. `grid_at` reads them.
  strength: vec4f,
  // The layer's own numbers.
  values: array<vec4f, 4>,
}

// The color a layer's picture of the tile has under a pixel, in linear
// light, and in `a` how much of the pixel it covers. The picture lies over
// the tile from its north-west sample to its south-east one. Its texels
// are as a canvas holds them: sRGB numbers already multiplied by their
// cover, so blending between a line and nothing does not darken the
// line's edge.
fn picture_at(picture: texture_2d<f32>, surface: Surface) -> vec4f {
  let place = surface.grid / f32(tile.size - 1u);
  let texel = textureSampleLevel(picture, normal_sampler, place, 0.0);
  let encoded = clamp(texel.rgb / max(texel.a, 1e-4), vec3f(0.0), vec3f(1.0));
  let low = encoded / 12.92;
  let high = pow((encoded + 0.055) / 1.055, vec3f(2.4));
  return vec4f(select(high, low, encoded <= vec3f(0.04045)), texel.a);
}

// The stored number that means "no value here" in a layer's grid for the
// whole box (ADR 028): a lake, or a grid that has not arrived.
const GRID_NO_VALUE = 65535u;

// What a layer's grid for the whole box says at a place: the numbers of
// the four samples around it, blended, and how much of that blend had a
// value, from 0 for none of it to 1.
struct GridBlend {
  // A sample's numbers, as many as the layer's grid has. The rest are 0.
  numbers: vec4f,
  valued: f32,
}

// The grid's blend at a world position, meters east and north. A sample
// with no value in any of its numbers takes no part, so the value beside
// a lake is the land's alone and `valued` falls toward the water. Outside
// the grid `valued` is 0. Each number is blended by itself: a layer whose
// numbers are the parts of one arrow, as wind's are, works out the
// arrow's length and direction from the blended parts and never blends
// lengths. Nothing is blended between two moments: the grid is one
// moment's.
fn grid_blend_at(grid: texture_2d<u32>, values: LayerValues, place: vec2f) -> GridBlend {
  let size = vec2i(textureDimensions(grid));
  // Samples east and south of the grid's north-west one.
  let at = vec2f(place.x - values.strength.y, values.strength.z - place.y)
    / max(values.strength.w, 1e-6);
  if (any(at < vec2f(0.0)) || any(at > vec2f(size - vec2i(1)))) {
    return GridBlend(vec4f(0.0), 0.0);
  }
  let base = min(vec2i(at), max(size - vec2i(2), vec2i(0)));
  let part = at - vec2f(base);
  var sum = vec4f(0.0);
  var valued = 0.0;
  for (var corner = 0; corner < 4; corner++) {
    let step = vec2i(corner & 1, corner >> 1u);
    // A texture with fewer than four channels reads 0 in the others.
    let stored = textureLoad(grid, min(base + step, size - vec2i(1)), 0);
    let share = mix(1.0 - part.x, part.x, f32(step.x)) * mix(1.0 - part.y, part.y, f32(step.y));
    if (all(stored.rgb != vec3u(GRID_NO_VALUE))) {
      sum += vec4f(stored) * share;
      valued += share;
    }
  }
  return GridBlend(sum / max(valued, 1e-6), valued);
}

// The same under a pixel, for a layer with one number at a sample: in `x`
// the value and in `y` how much of the blend had one.
fn grid_at(grid: texture_2d<u32>, values: LayerValues, surface: Surface) -> vec2f {
  let blend = grid_blend_at(grid, values, surface.world.xy);
  return vec2f(blend.numbers.x, blend.valued);
}

// The layers' pieces of shader are put here when the page starts
// (composeShader in src/layers/layer.ts), and called from `fs`.
// LAYERS: declarations

struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) height: f32,
  // Where the point is in the tile, counted in samples east and south of
  // the north-west one.
  @location(1) grid: vec2f,
  // How far the point is from the camera, in bands. See `bands_at`.
  @location(2) bands: f32,
  // How much ground there is, as the level drawn here has it (x) and as
  // the next coarser level has it (y): 1 on the ground, 0 where there is
  // none, and between the two on a wall that closes the ground's edge.
  @location(3) ground: vec2f,
  // How much ground there is in what is drawn here: the two above, mixed
  // by how far this vertex has changed into the coarser level. Whether
  // there is anything to draw is decided by this one. The two above mean
  // a level each, and where the level changes along a triangle its
  // corners do not mean the same two, so blended across it they say
  // nothing. This one, like the height, is the same at a vertex from
  // whichever of the two levels it is worked out.
  @location(4) present: f32,
}

// The stored value of a sample with no data (NO_DATA in heightmap.ts).
const NO_DATA = 65535u;
// Such a sample is given this height, far below any ground, and anything
// below the limit is read as "nothing here". A real number is used and not
// NaN, because shader compilers are free to assume a value is never NaN.
const NO_DATA_HEIGHT = -100000.0;
const NO_DATA_LIMIT = -50000.0;

// The height of a place outside the tile, which a wall on the tile's open
// edge asks for. It has no data, with one exception.
//
// Where the built area has an inside corner on the tile's corner, the tile
// across that corner has ground along the line the wall's last cell runs
// up to. The coarser tile that holds the corner inside it has those
// samples, and its wall there ends on them and not on the floor.
//
// Cells are split along the south-west to north-east diagonal. If the
// quarter with no ground lies north-east or south-west of the corner, that
// diagonal runs from the corner out into it. Each of the two tiles then
// has both ground corners of one of the coarser tile's two triangles, and
// draws that one as it is. Its other triangle goes to the floor where the
// coarser tile has ground, and so lies inside what the tile across draws.
//
// If the quarter lies north-west or south-east, the diagonal joins the two
// tiles' edges: one triangle is ground between the corner and a sample of
// each tile, and the wall hangs from the diagonal. Neither tile has both
// samples. So the tile whose east or west edge ends at the corner is told
// the other's (`Tile.beyond`, corners.ts), and draws both triangles. That
// corner is its north-east one if the open edge is its east, and its
// south-west one if it is its west. The other tile is told nothing, and
// its wall there lies inside the first tile's.
//
// Only the places a power of two of samples out are known. Each level's
// wall asks for one and two of its own cells out, which those are.
fn beyond_at(sample: vec2i, last: i32) -> f32 {
  let east = sample.y == 0 && sample.x > last;
  let west = sample.y == last && sample.x < 0;
  let out = select(-sample.x, sample.x - last, east);
  let level = i32(firstTrailingBit(u32(max(out, 1))));
  if (!(east || west) || out != (1 << u32(level)) || level >= BEYOND_COUNT) {
    return NO_DATA_HEIGHT;
  }
  let at = select(BEYOND_COUNT, 0, east) + level;
  return tile.beyond[at / 4][at % 4];
}

// A sample's height in meters.
fn height_at(sample: vec2i) -> f32 {
  let last = vec2i(i32(tile.size) - 1);
  if (any(sample < vec2i(0)) || any(sample > last)) {
    return beyond_at(sample, last.x);
  }
  let stored = textureLoad(heightmap, sample, 0).r;
  return select(tile.base + f32(stored) * tile.step, NO_DATA_HEIGHT, stored == NO_DATA);
}

fn has_data(height: f32) -> bool {
  return height > NO_DATA_LIMIT;
}

// The sample a vertex stands on. Vertex n of the first size * size is the
// sample at (n % size, n / size). After those come the skirt's vertices in
// four rows, each of four runs of `size`, one run per edge in the order
// north, east, south, west. A skirt vertex belongs to an edge sample.
fn sample_of(index: i32, size: i32) -> vec2i {
  let skirt_index = index - size * size;
  if (skirt_index < 0) {
    return vec2i(index % size, index / size);
  }
  let along = skirt_index % size;
  switch ((skirt_index / size) % 4) {
    case 0: { return vec2i(along, 0); }
    case 1: { return vec2i(size - 1, along); }
    case 2: { return vec2i(along, size - 1); }
    default: { return vec2i(0, along); }
  }
}

// Whether the tile has no tile beside it on an edge: 0 north, 1 east,
// 2 south, 3 west.
fn is_open(edge: i32) -> bool {
  return (tile.walls & (1u << u32(edge))) != 0u;
}

// Which way a skirt vertex of an open edge stands out from its edge sample,
// in samples east and south: straight out from the edge. The grid's cells
// are split along the south-west to north-east diagonal, so where two open
// edges meet at the tile's north-east or south-west corner the coarser
// tile's two walls meet along that diagonal, and the corner's vertex
// stands out along it. At the other two corners the walls end square and
// a triangle joins them (`buildGridIndices` in renderer.ts).
fn outward(edge: i32, sample: vec2i, size: i32) -> vec2i {
  switch (edge) {
    case 0: {
      return vec2i(select(0, 1, sample.x == size - 1 && is_open(1)), -1);
    }
    case 1: {
      return vec2i(1, select(0, -1, sample.y == 0 && is_open(0)));
    }
    case 2: {
      return vec2i(select(0, -1, sample.x == 0 && is_open(3)), 1);
    }
    default: {
      return vec2i(-1, select(0, 1, sample.y == size - 1 && is_open(2)));
    }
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
  let by_distance = Morph(level, select(t, 0.0, level == coarsest));
  // A tile being eased in is drawn at least `coarseness` levels up. Where
  // distance already calls for more, distance decides, as it always does
  // once the tile has come down to 0.
  let least = min(tile.coarseness, f32(coarsest));
  if (least <= f32(by_distance.level) + by_distance.t) {
    return by_distance;
  }
  let eased_level = u32(floor(least));
  return Morph(eased_level, least - f32(eased_level));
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
  // A point on the tile's south or east edge is in a cell outside the
  // tile, and the corners that count there are still the tile's own. A
  // point of a wall on an open edge is outside altogether.
  let cell = vec2i(floor(grid / f32(step))) * step;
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

// Height and how much ground there is: x is the height, and y is 1 on
// ground, 0 where there is none, and between the two on the triangles in
// between. A corner with no data stands on the floor, as it does in the
// coarser tile, so those triangles slope from the ground's edge down to
// the floor: y is the share of the height that comes from corners with data.
fn coarse_height(sample: vec2i, step: i32, size: i32) -> vec2f {
  let corners = corners_at(vec2f(sample), step, size);
  var height = 0.0;
  var present = 0.0;
  for (var i = 0; i < 3; i++) {
    let weight = corners.weights[i];
    let stored = height_at(corners.samples[i]);
    let known = has_data(stored);
    height += weight * select(tile.floor, stored, known);
    present += select(0.0, weight, known);
  }
  return vec2f(height, present);
}

// Where a level's normals start in the normal texture, in texels. The
// tile's own level is in the north-west corner. The coarser ones are in a
// column to its east, one under the other: `normalLayout` in normals.ts.
fn normal_origin(level: u32, size: i32) -> vec2f {
  if (level == 0u) {
    return vec2f(0.0);
  }
  let cells = u32(size - 1);
  // The levels above this one have cells / 2 + 1, cells / 4 + 1, ... samples.
  return vec2f(f32(size), f32(cells - (cells >> (level - 1u)) + (level - 1u)));
}

// The east and north parts of the surface normal at any point of the tile,
// as a tile `level` levels coarser lights it: the normals at the four
// samples of that level around the point, blended by how close it is to
// each. A point on a sample reads that sample's normal alone, so the blend
// never reaches into the level stored beside it.
fn normal_at(grid: vec2f, level: u32, size: i32) -> vec2f {
  let texel = normal_origin(level, size) + grid / f32(1u << level) + 0.5;
  return textureSampleLevel(normals, normal_sampler, texel / vec2f(textureDimensions(normals)), 0.0).rg;
}

// The step of the level after `level`, or the same step if there is none.
fn next_step(level: u32, size: i32) -> i32 {
  return min(i32(2u << level), size - 1);
}

// A wall on an open edge.
//
// An edge with no tile beside it is the edge of the data. The next coarser
// tile has the same edge inside it, with samples that have no data beyond,
// and closes it with the triangles between the ground and those samples.
// The skirt of an open edge is that same wall, so that nothing moves when
// one tile gives way to the other. It is what the tile's own mesh would
// draw if the tile went on past the edge with samples that have no data:
// two rings of cells of the level drawn there, which is the level the
// distance of the wall's foot calls for.
//
// - Each ring has two rows of skirt vertices. The outer row stands on the
//   ring's outer side, one cell out from the edge for the first ring and
//   two for the second. The inner row stands where the diagonal that splits
//   the ring's cells crosses the vertex's own line out from the edge. With
//   a vertex there, every triangle of the skirt lies inside one triangle
//   of those cells.
// - Each vertex has the height the morphing rule gives a sample with no
//   data at its place. The foot of the wall is on the first ring's outer
//   side at the vertex's own level. Over the far part of the band that side
//   comes up to half the ground's height, by which time the wall is one
//   straight slope two cells wide: the next level's wall. The second ring's
//   outer side is always on the floor.
// - A vertex cannot jump a cell out when the next band starts. Where the
//   level changes along an edge, the triangles between a vertex that has
//   jumped and one that has not would stand out of the wall. So over the
//   near part of a band, where the wall is one cell wide and the second
//   ring is flat on the floor and not drawn, that ring grows from no width
//   to a cell. The first ring's jump at the start of a band is along the
//   slope it is already part of.

// There is no vertex buffer, so the index buffer alone describes the mesh.
@vertex
fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  let size = i32(tile.size);
  let sample = sample_of(i32(index), size);
  let skirt_index = i32(index) - size * size;
  let on_skirt = skirt_index >= 0;
  let edge = (skirt_index / size) % 4;
  // 0 and 1 are the first ring's inner and outer row, 2 and 3 the second's.
  let row = skirt_index / (4 * size);
  // A skirt vertex on an edge with no tile beside it is part of a wall.
  let open = on_skirt && is_open(edge);
  // Rows run north to south, so Y falls as the row number grows.
  let edge_place = vec2f(
    tile.north_west.x + f32(sample.x) * tile.spacing,
    tile.north_west.y - f32(sample.y) * tile.spacing,
  );
  let stored = height_at(sample);
  // A sample with no data is as far away as the floor below it, and so is
  // the foot of a wall.
  let bands = bands_at(vec3f(edge_place, select(tile.floor, stored, has_data(stored) && !open)));
  let morph = morph_at(bands, size);
  let step = i32(1u << morph.level);

  // How far out a wall's vertex is, in samples: its ring's inner side, and
  // how far across the ring. An inner row is on the cells' diagonal, which
  // runs from south-west to north-east: how far along the cell the vertex
  // is, counted from the cell's west end on the north and west edges and
  // from its east end on the other two.
  let along = select(sample.y, sample.x, edge % 2 == 0) % step;
  let across = select(select(step - along, along, edge % 3 == 0), step, row % 2 == 1);
  let ring = select(0, step, row >= 2);
  let direction = outward(edge, sample, size);
  // Where the vertex is in the tile's grid. A wall's vertex is outside it.
  let at = select(sample, sample + direction * (ring + across), open);
  let near = coarse_height(at, step, size);
  let far = coarse_height(at, next_step(morph.level, size), size);
  // Where there is no ground the vertex stands on the floor. A triangle
  // between it and ground is the wall that closes the ground's edge, if
  // the tile has walls. If not, the fragment shader throws it away. Like
  // the ground, the wall is the next coarser level's by the end of a band.
  let height = mix(near.x, far.x, morph.t);
  // A skirt vertex hangs straight below its edge sample. The skirt is as
  // deep as the level drawn here needs, so it too is the same before and
  // after a tile is swapped: twice as deep for each level coarser.
  let skirt = tile.skirt * exp2(f32(morph.level)) * (1.0 + morph.t);
  // No skirt hangs below the floor, or it would show under a wall.
  let lowest = select(height - skirt, tile.floor, (tile.walls & WALL_INSIDE) != 0u);
  let hung = max(height - skirt, lowest);
  // How wide a wall's second ring is, as a share of a cell: it grows over
  // the near part of the band, and is whole for as long as the first
  // ring's outer side is off the floor.
  let within = bands / exp2(f32(morph.level));
  let grown = select(1.0, clamp((within - 1.0) / (MORPH_START - 1.0), 0.0, 1.0), morph.t == 0.0);
  let reach = f32(ring) + f32(across) * select(1.0, grown, row >= 2);
  let place = edge_place
    + vec2f(direction) * vec2f(tile.spacing, -tile.spacing) * select(0.0, reach, open);
  let world = vec3f(place, select(height, select(hung, height, open), on_skirt));

  var out: VertexOut;
  out.position = frame.view_projection * vec4f(world, 1.0);
  // A skirt is colored and lit as the edge above it, so it reads as more
  // of the same ground and not as a wall.
  out.height = height;
  out.grid = vec2f(sample);
  out.bands = bands;
  out.ground = vec2f(near.y, far.y);
  out.present = mix(near.y, far.y, morph.t);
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
// The color of a wall that closes the ground's edge, in linear light.
const WALL_COLOR = vec3f(0.11, 0.14, 0.17);
const CONTOUR_INTERVAL = 50.0;

// Linear light to the sRGB encoding a display expects.
fn to_srgb(linear: vec3f) -> vec3f {
  let low = linear * 12.92;
  let high = 1.055 * pow(linear, vec3f(1.0 / 2.4)) - 0.055;
  return select(high, low, linear <= vec3f(0.0031308));
}

// A horizon map's directions, and the degrees a stored 255 stands for.
// Also in src/terrain/fhz1.ts, which refuses a file that says otherwise.
const HORIZON_DIRECTIONS = 23;
const HORIZON_DEGREES = 75.0;
// The sun's width as seen from the ground, in degrees: 32 arc minutes.
const SUN_WIDTH = 32.0 / 60.0;

// The skyline at a point of the map toward one of its directions, in
// degrees above level, blended between the four places around the point.
fn skyline_at(place: vec2f, direction: i32) -> f32 {
  let texel = textureSampleLevel(horizons, normal_sampler, place, direction / 4, 0.0);
  return texel[direction % 4] * HORIZON_DEGREES;
}

// How much of the sun's width is above the skyline at a point of the tile,
// from 0 in the shade of other ground to 1 in the open. The skyline toward
// the sun is blended from the two stored directions either side of the
// sun's bearing. The light comes in over the sun's own width, so the edge
// of a shadow is as soft as the ridge that casts it is far. Over a level
// skyline this is the same number as `frame.sun_light`.
fn sun_showing(grid: vec2f) -> f32 {
  let places = vec2f(textureDimensions(horizons));
  let across = tile.horizon.xy + grid / f32(tile.size - 1u) * tile.horizon.z;
  // A place is the middle of its texel.
  let place = (across * (places - 1.0) + 0.5) / places;
  let bearing = clamp(frame.shadow.x, 0.0, f32(HORIZON_DIRECTIONS - 1));
  let before = min(i32(bearing), HORIZON_DIRECTIONS - 2);
  let skyline = mix(skyline_at(place, before), skyline_at(place, before + 1), bearing - f32(before));
  return clamp((frame.shadow.y - skyline) / SUN_WIDTH + 0.5, 0.0, 1.0);
}

@fragment
fn fs(in: VertexOut) -> @location(0) vec4f {
  let size = i32(tile.size);
  let morph = morph_at(in.bands, size);
  // A triangle with a corner on missing ground is a wall, or not drawn at
  // all if the tile has no walls: the blended value is below 1 everywhere
  // inside it. Where all three corners are missing there is nothing to draw.
  // The value is mixed at each vertex with the vertex's own level and not
  // here from `ground` with the pixel's: where the level changes along a
  // wall, that left sky pixels in it (issue 98).
  if (in.present < select(0.9999, 0.00001, (tile.walls & WALL_INSIDE) != 0u)) {
    discard;
  }

  let span = max(tile.height_range.y - tile.height_range.x, 1.0);
  let t = clamp((in.height - tile.height_range.x) / span, 0.0, 1.0);
  var ground = mix(LOW_COLOR, HIGH_COLOR, t);

  // The normal comes from the tile's normal texture and follows the same
  // rule as the height: the level this distance calls for, changing into
  // the next coarser one over the far part of its band.
  let coarsest = countTrailingZeros(u32(size - 1));
  let leaning = mix(
    normal_at(in.grid, morph.level, size),
    normal_at(in.grid, min(morph.level + 1u, coarsest), size),
    morph.t,
  );
  // The texture holds the east and north parts. The up part is what is
  // left of the unit length.
  let normal = normalize(vec3f(leaning, sqrt(max(1.0 - dot(leaning, leaning), 0.0))));

  let surface = Surface(
    vec3f(tile.north_west + vec2f(in.grid.x, -in.grid.y) * tile.spacing, in.height),
    normal,
    in.grid,
  );
  // Layers that color the ground itself, before it is lit.
  // LAYERS: ground

  // Ground in the shade of other ground gets the sky's light only. A
  // skyline is never below level, so this never adds light to a sun that
  // is going down.
  var sunlit = frame.sun_light;
  if (frame.shadow.z > 0.0) {
    sunlit = min(sunlit, sun_showing(in.grid));
  }
  let sun = SUN_LIGHT * sunlit * max(dot(normal, frame.sun_direction), 0.0);
  let sky = SKY_LIGHT * (0.5 + 0.5 * normal.z);
  var color = ground * (sun + sky);

  // Distance to the nearest contour, in pixels, so lines stay one pixel wide.
  let level = in.height / CONTOUR_INTERVAL;
  let pixels_from_line = abs(fract(level - 0.5) - 0.5) / max(fwidth(level), 1e-6);
  let line = 1.0 - clamp(pixels_from_line, 0.0, 1.0);
  color = mix(color, color * 0.4, line * 0.6);
  // Layers drawn over the lit ground.
  // LAYERS: ink
  // A wall is a cut through the ground and not a slope: one color all
  // over. Ground that is a wall one level coarser turns into one over the
  // far part of the band, as its shape does.
  let on_wall = select(vec2f(0.0), vec2f(1.0), in.ground < vec2f(0.9999));
  color = mix(color, WALL_COLOR, mix(on_wall.x, on_wall.y, morph.t));

  return vec4f(to_srgb(color), 1.0);
}
