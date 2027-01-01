// Draws heightmap tiles as grid meshes. A grid is flat in memory: each
// vertex finds its own position and height from its index, in the shader.
// One frame draws any number of tiles, each with its own heightmap texture
// and the texture of surface normals that lights it.

import type { Mat4 } from "wgpu-matrix";
import { DEPTH_CLEAR, DEPTH_COMPARE, DEPTH_FORMAT, type FrameTarget } from "../gpu/targets";
import {
  composeShader,
  layerAtLine,
  LAYER_BLOCK_BYTES,
  LAYER_VALUES,
  type Layer,
} from "../layers/layer";
import shaderSource from "../shaders/terrain.wgsl?raw";
import { BEYOND_COUNT, CORNERS } from "./corners";
import { EDGES, mendEdges, UNMENDED, type Beside } from "./edges";
import {
  HORIZON_BEARING_STEP,
  HORIZON_DIRECTIONS,
  HORIZON_FIRST_BEARING,
  horizonBytes,
  horizonLayers,
  horizonTexels,
  unreadable,
  type Skylines,
} from "./fhz1";
import { heightsInMeters, type Heightmap } from "./heightmap";
import { bakeNormals, normalBytes, normalLayout, NORMAL_TEXEL_BYTES } from "./normals";

/** What changes from one frame to the next. */
export interface FrameView {
  viewProjection: Mat4;
  /** Unit vector from the ground toward the sun, in world space. */
  sunDirection: readonly [number, number, number];
  /**
   * How much of its light the sun gives, from 0 to 1 (`sunLight` in
   * lighting/sun.ts). Left out, the sun is up and gives all of it.
   */
  sunLight?: number;
  /**
   * The camera position in world meters, for a layer that draws by how
   * far the ground is: the wind's arrows stand further apart far away.
   * Left out, it is the one `morph` has, and the world's origin if there
   * is no `morph` either.
   */
  eye?: readonly [number, number, number];
  /**
   * The sun that casts shadows (ADR 015): its bearing clockwise from the
   * grid's north and its height above level, both in radians. Ground
   * whose horizon map has the skyline above it gets the sky's light only.
   * A tile that was given no map (`shadeFrom`) is lit as if nothing stood
   * round it. Left out, nothing casts a shadow.
   */
  shadow?: { azimuth: number; elevation: number };
  /**
   * Draws ground far from the camera in the shape of coarser levels, so
   * that swapping a tile for finer or coarser ones changes nothing on
   * screen. Left out, every tile is drawn with its own samples as they are.
   */
  morph?: {
    /** The camera position in world meters. */
    eye: readonly [number, number, number];
    /** How far away a 1 m cell is as wide on screen as selection allows. See `fullDetailDistance`. */
    fullDetailDistance: number;
  };
}

/** How one tile is drawn, beyond its heights. */
export interface TileOptions {
  /**
   * The heights that get the lowest and highest ground color. Tiles drawn
   * together are given the same range, so their colors meet at the seams.
   * Left out, it is the tile's own lowest and highest height.
   */
  colorRange?: readonly [number, number];
  /**
   * Meters of skirt hung below the tile's four edges. A neighbor drawn at
   * another level of detail does not share every edge vertex, which leaves
   * slivers of sky between the two. The skirt fills them. 0 for none.
   */
  skirt?: number;
  /**
   * Closes the ground where it ends with a wall down to `floor`, a height
   * in meters, so that nobody sees under it. Inside the tile that is
   * wherever ground has samples with no data beside it. `open` says which
   * of the tile's edges (north, east, south, west) has no tile beside it:
   * the skirt of such an edge goes down to the floor. Left out, the
   * ground just ends.
   */
  walls?: { floor: number; open: readonly boolean[] };
}

/**
 * Makes a layer's picture of one tile: a canvas or image that lies over
 * the tile from its north-west sample to its south-east one, clear where
 * the layer has nothing to show. `undefined` if the layer has nothing on
 * this tile at all, which costs the tile no memory.
 */
export type Painter = () => OffscreenCanvas | HTMLCanvasElement | ImageBitmap | undefined;

/**
 * A horizon map on the GPU (ADR 015): the skylines of one terrain tile of
 * 4 m samples or coarser, which that tile reads, and so do the finer tiles
 * under it if it is a 4 m one.
 */
export interface HorizonMap {
  /** Bytes it holds on the GPU. */
  readonly bytes: number;
  /** Frees it. No tile that still reads it may be drawn again before it is given another. */
  destroy(): void;
}

/**
 * The part of a horizon map that lies over a tile: where the tile's
 * north-west sample is in the map, as shares of the map's side east and
 * south of its north-west place, and the tile's side as a share of the
 * map's. [0, 0, 1] for a tile with a map of its own.
 */
export type HorizonPart = readonly [east: number, south: number, scale: number];

/** Bytes of one texel of a layer's picture. */
export const PICTURE_TEXEL_BYTES = 4;

/**
 * A tile the renderer can draw. Its textures and uniform block are made
 * when it is first drawn, not when it is created, because a view holds
 * many tiles it is not drawing: the coarser tiles above the drawn ones.
 */
export interface TerrainTile {
  readonly heightmap: Heightmap;
  /**
   * Bytes the tile holds on the GPU now: its heightmap texture, its normal
   * texture and its uniform block. 0 before it is first drawn and after
   * `release`.
   */
  readonly gpuBytes: number;
  /**
   * Puts the tile's textures on the GPU if they are not there. `render`
   * does this for every tile it is given. Whoever counts memory calls it
   * first, to count the tile as it will be drawn.
   *
   * "normals" puts only the normal texture there, for a tile that is not
   * drawn yet and may be soon. Its edges can then be mended ahead of time.
   */
  upload(what?: "normals"): void;
  /**
   * Frees GPU memory of a tile that is not being drawn, and keeps its
   * heights on the CPU. The tile can be drawn again, and `upload` then
   * makes again what was freed.
   *
   * "heights" frees the heightmap texture, which is a copy of the heights
   * the tile keeps anyway, so it costs one texture write to bring back.
   * "all" frees the normal texture as well, and normals not yet uploaded.
   * Bringing those back means working them out again from the heights:
   * `upload` does it on the page's thread, about 3 ms, unless
   * `heightmap.normals` has been given them again by then.
   */
  release(what: "heights" | "all"): void;
  /**
   * Draws the tile at least this many levels coarser than its own samples,
   * however near the camera is: 1 is its parent's shape, 0.5 halfway there,
   * 0 the tile as distance alone has it. Kept until it is set again. A tile
   * that arrived late is eased in with it (ease.ts).
   */
  ease(coarseness: number): void;
  /**
   * Measures the normals along the tile's edges again, across each edge,
   * with samples from the heightmaps beside it (edges.ts), wherever that
   * has become possible since the last call, and writes them over the
   * edges of the tile's normal texture. Nothing else of the tile changes.
   *
   * False if the tile has no normal texture now, and so nothing was done:
   * before its first `upload`, and after `release("all")`. The next
   * `upload` then works the normals out from the tile's own heights
   * alone, and its edges are one-sided until this is called again.
   */
  mendEdges(beside: Beside): boolean;
  /**
   * Tells the tile the ground past its north-east and its south-west
   * corner, which a wall on its east or west edge ends on where the built
   * area has an inside corner there: the list `groundBeyond` in corners.ts
   * makes, heights in meters with NaN where there is no ground. Kept until
   * it is set again. A tile that was never told draws such a wall as if
   * nothing were across its corners.
   */
  closeCorners(beyond: Float32Array): void;
  /**
   * For each edge (north, east, south, west), the finest level of the
   * tile's normals that is measured across it now: 0 once a tile of the
   * same level has supplied the samples, which is as good as it gets, and
   * UNMENDED (edges.ts) while they are as the tile's own heights gave
   * them. All UNMENDED again after `release("all")`.
   */
  readonly mendedFrom: readonly number[];
  /**
   * Gives the tile what makes a layer's picture of it, for a layer that
   * has pictures (`picture` in layers/layer.ts), or takes it away with
   * `undefined`. The picture is made when the tile is next uploaded and
   * not before, so a tile that is held and not drawn costs nothing. It is
   * freed by `release("all")` and made again by the `upload` after, and
   * counted in `gpuBytes` while it is there. A tile that is on the GPU
   * now has it from its next frame.
   */
  paint(layer: string, painter: Painter | undefined): void;
  /**
   * Gives the tile the horizon map its shadows are read from, and which
   * part of the map lies over it, or takes the map away with `undefined`.
   * Kept until it is set again, also through `release`. The map is not the
   * tile's own: many tiles read one, and whoever made it frees it. A tile
   * with no map has no ground's shadow on it.
   */
  shadeFrom(map: HorizonMap | undefined, part?: HorizonPart): void;
  /** Frees everything. The tile must not be drawn again. */
  destroy(): void;
}

export interface TerrainRenderer {
  /** Takes a heightmap. Nothing is uploaded until the tile is first drawn. */
  createTile(heightmap: Heightmap, options?: TileOptions): TerrainTile;
  /**
   * Puts the skylines of a horizon file on the GPU. Throws if they are not
   * the directions and steps the shader is written for.
   */
  createHorizonMap(skylines: Skylines): HorizonMap;
  /** Draws one frame of the given tiles into the target. */
  render(target: FrameTarget, view: FrameView, tiles: readonly TerrainTile[]): void;
}

/**
 * A layer's values over the whole box at one moment (ADR 028): whole
 * numbers on a grid of the terrain's own projection, row by row from the
 * north-west corner. 65,535 means no value there.
 */
export interface BoxGrid {
  columns: number;
  rows: number;
  /**
   * The numbers at each sample, one array of the whole grid for each:
   * one for snow depth, three for wind (its part to the east, its part to
   * the north, the gust). At most four. A sample with 65,535 in any of
   * them has no value.
   */
  stored: readonly Uint16Array[];
  /** The world position of the north-west sample, in meters. */
  west: number;
  north: number;
  /** Meters between samples. */
  spacing: number;
}

/** The layers a renderer lays over the ground (ADR 012), and how strongly. */
export interface LayerControls {
  /** The layers the renderer was made with, in the order they are laid over the ground. */
  readonly layers: readonly Layer[];
  /**
   * How strongly a layer is laid over the ground from the next frame on: 0
   * for off, which every layer starts at, to 1. Kept until it is set again.
   */
  setLayer(id: string, strength: number): void;
  /** What `setLayer` last gave the layer. */
  layerStrength(id: string): number;
  /**
   * Gives a layer that has a grid for the whole box (`grid` in
   * layers/layer.ts) the grid of one moment, or takes it away with
   * `undefined`. Drawn from the next frame on, on every tile alike. The
   * grid before it is freed. Until a layer is given one, no place has a
   * value and the layer adds nothing.
   */
  setGrid(id: string, grid: BoxGrid | undefined): void;
  /** Bytes the layers' grids hold on the GPU now. 48 kB for one snow snapshot, 192 kB for an hour of wind. */
  readonly gridBytes: number;
  /**
   * What the shader compiler said was wrong, each message starting with
   * the layer whose piece of shader it is about, if it is about one.
   * Empty when the shader is sound.
   */
  shaderErrors(): Promise<string[]>;
}

/** The stored number that means "no value" in a grid for the whole box. GRID_NO_VALUE in terrain.wgsl. */
const GRID_NO_VALUE = 0xffff;
/** How many numbers a sample of such a grid can have: the channels of a texture. */
const GRID_MOST_NUMBERS = 4;
/**
 * The texture that holds samples of so many numbers, and how many it has
 * room for. There is no texture of three, so wind's three sit in one of
 * four with a 0 beside them.
 */
function gridTexture(numbers: number): { format: GPUTextureFormat; channels: number } {
  if (numbers === 1) return { format: "r16uint", channels: 1 };
  if (numbers === 2) return { format: "rg16uint", channels: 2 };
  return { format: "rgba16uint", channels: 4 };
}
/** Bytes in the per-frame uniform block. See `Frame` in terrain.wgsl. */
const FRAME_UNIFORM_SIZE = 112;
/** Where the sun direction starts in that block, after the mat4x4f. */
const SUN_DIRECTION_OFFSET = 64;
/** Where the share of the sun's light is: in the padding after the sun direction. */
const SUN_LIGHT_OFFSET = 76;
/** Where the camera position starts. The distance that follows it fills the vec3f's padding. */
const EYE_OFFSET = 80;
const INVERSE_FULL_DETAIL_DISTANCE_OFFSET = 92;
/** Where the sun that casts shadows starts: its place among a map's directions, its height in degrees, and whether shadows are drawn. */
const SHADOW_OFFSET = 96;
const DEGREES = Math.PI / 180;
/** Where the heights past a tile's corners start in the per-tile uniform block. */
const BEYOND_OFFSET = 48;
/** How many of those heights there are. */
const BEYOND_HEIGHTS = CORNERS.length * BEYOND_COUNT;
/** Where the part of the horizon map that lies over the tile starts, after those heights. */
const HORIZON_OFFSET = BEYOND_OFFSET + BEYOND_HEIGHTS * Float32Array.BYTES_PER_ELEMENT;
/** Bytes in the per-tile uniform block. See `Tile` in terrain.wgsl. */
const TILE_UNIFORM_SIZE = HORIZON_OFFSET + 4 * Float32Array.BYTES_PER_ELEMENT;
/** A tile with a horizon map of its own reads all of it. */
const WHOLE_MAP: HorizonPart = [0, 0, 1];
/** The height the shader reads as "no ground here". NO_DATA_HEIGHT in terrain.wgsl. */
const NO_DATA_HEIGHT = -100000;
/** Where a tile's coarseness is in that block. It is the one part that changes after the tile is made. */
const COARSENESS_OFFSET = 36;
/** Bytes a height takes in the heightmap texture: the 16-bit number the tile's file holds. */
/** The bit of a tile's `walls` that closes the ground's edges inside the tile. See `Tile` in terrain.wgsl. */
const WALL_INSIDE = 16;
const HEIGHT_TEXEL_BYTES = Uint16Array.BYTES_PER_ELEMENT;

/**
 * Rows of vertices in a tile's skirt. A wall on an edge with no tile beside
 * it needs four (see `vs` in terrain.wgsl). A skirt between two tiles
 * needs one, and has the others in the same place.
 */
const SKIRT_ROWS = 4;

/** Bytes a tile of `size` samples a side takes on the GPU. */
export function tileGpuBytes(size: number): number {
  return size * size * HEIGHT_TEXEL_BYTES + normalBytes(size) + TILE_UNIFORM_SIZE;
}

/**
 * The index buffer for a tile of `size` samples a side.
 *
 * First the ground: two triangles per grid cell, counter-clockwise when seen
 * from above, with vertex numbers that are heightmap sample numbers,
 * `row * size + column`.
 *
 * Then the skirt: a wall hanging from each of the four edges. Its vertices
 * are numbered after the samples, in SKIRT_ROWS rows of four runs of
 * `size`: north, east, south, west (the shader's `sample_of` and `vs`
 * place them). The first row hangs from the edge and each of the others
 * from the row before. Each wall faces outward, so the tile's own
 * back-face culling keeps it when it is seen from outside the tile.
 *
 * Between two tiles all rows are in one place under the edge, and only
 * the first draws anything. On an edge with no tile beside it the rows
 * stand out from the edge, one beyond the other, as the wall that closes
 * the ground there: two rings of cells past the edge, each with a row on
 * its cells' diagonal and a row on its outer side. Two such walls that
 * meet at the tile's north-west or south-east corner end square, and the
 * last triangles join them: one between the two first rings and two
 * between the second rings. At the other two corners the shader joins
 * them by where it puts the corner's vertices.
 */
export function buildGridIndices(size: number): Uint32Array {
  const cells = size - 1;
  const indices = new Uint32Array(cells * cells * 6 + SKIRT_ROWS * 4 * cells * 6 + 2 * 9);
  let next = 0;
  for (let row = 0; row < cells; row++) {
    for (let column = 0; column < cells; column++) {
      const northWest = row * size + column;
      const northEast = northWest + 1;
      const southWest = northWest + size;
      const southEast = southWest + 1;
      indices[next++] = southWest;
      indices[next++] = southEast;
      indices[next++] = northEast;
      indices[next++] = southWest;
      indices[next++] = northEast;
      indices[next++] = northWest;
    }
  }

  const skirtStart = size * size;
  // The sample each edge's k-th vertex stands on, matching `sample_of`.
  const edges: ((k: number) => number)[] = [
    (k) => k, // north, west to east
    (k) => k * size + cells, // east, north to south
    (k) => cells * size + k, // south, west to east
    (k) => k * size, // west, north to south
  ];
  const skirtRow = (row: number, edge: number) => (k: number) =>
    skirtStart + (row * 4 + edge) * size + k;
  edges.forEach((sample, edge) => {
    // Walking the tile's rim clockwise (seen from above) keeps the outside
    // on the left. North and east already run that way. South and west run
    // against it, so their pairs are taken in the other order.
    const clockwise = edge < 2;
    // Each piece of wall between two neighboring samples is split along
    // the diagonal the ground's cells are split along, south-west to
    // north-east. A wall on an open edge is then, triangle for triangle,
    // what the tile's own mesh would draw one cell past the edge.
    const alongRows = edge % 2 === 0;
    for (let row = 0; row < SKIRT_ROWS; row++) {
      const top = row === 0 ? sample : skirtRow(row - 1, edge);
      const bottom = skirtRow(row, edge);
      for (let k = 0; k < cells; k++) {
        const a = clockwise ? k : k + 1;
        const b = clockwise ? k + 1 : k;
        indices.set(
          alongRows
            ? [top(a), top(b), bottom(b), top(a), bottom(b), bottom(a)]
            : [top(a), top(b), bottom(a), top(b), bottom(b), bottom(a)],
          next,
        );
        next += 6;
      }
    }
  });

  // The north-west corner, between the west ends of the north wall and the
  // north ends of the west wall, and the south-east corner, between the
  // east ends of the south wall and the south ends of the east wall.
  for (const [corner, edge, beside, k] of [
    [0, 0, 3, 0],
    [size * size - 1, 2, 1, cells],
  ] as const) {
    // The outer side of each wall's first ring, and of its second.
    const first = skirtRow(1, edge)(k);
    const second = skirtRow(3, edge)(k);
    const firstBeside = skirtRow(1, beside)(k);
    const secondBeside = skirtRow(3, beside)(k);
    indices.set(
      [
        ...[corner, first, firstBeside],
        ...[first, secondBeside, firstBeside],
        ...[first, second, secondBeside],
      ],
      next,
    );
    next += 9;
  }
  return indices;
}

export function createTerrainRenderer(
  device: GPUDevice,
  format: GPUTextureFormat,
  layers: readonly Layer[] = [],
): TerrainRenderer & LayerControls {
  // One shader for the ground and every layer, put together once (ADR 012).
  const shader = composeShader(shaderSource, layers);
  const module = device.createShaderModule({ label: "terrain", code: shader.code });
  const shaderErrors = module.getCompilationInfo().then((info) =>
    info.messages
      .filter((message) => message.type === "error")
      .map((message) => {
        const layer = layerAtLine(shader, message.lineNum);
        return `${layer ? `layer "${layer}"` : "terrain shader"}: ${message.message}`;
      }),
  );
  void shaderErrors.then((errors) => errors.forEach((error) => console.error(error)));

  const pipeline = device.createRenderPipeline({
    label: "terrain",
    layout: "auto",
    vertex: { module, entryPoint: "vs" },
    fragment: { module, entryPoint: "fs", targets: [{ format }] },
    // The underside of the ground is never seen, so it is not drawn.
    primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "back" },
    depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: DEPTH_COMPARE },
  });

  // Group 0 changes every frame (the camera and the sun). Group 1 belongs to a tile.
  const frameData = new Float32Array(FRAME_UNIFORM_SIZE / Float32Array.BYTES_PER_ELEMENT);
  const frameUniforms = device.createBuffer({
    label: "frame uniforms",
    size: FRAME_UNIFORM_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  // Each layer's strength and its own numbers, in the order of `layers`.
  const layerData = new Float32Array((layers.length * LAYER_BLOCK_BYTES) / 4);
  const layerUniforms = device.createBuffer({
    label: "layer uniforms",
    size: Math.max(layerData.byteLength, LAYER_BLOCK_BYTES),
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const layerIndex = (id: string): number => {
    const index = layers.findIndex((layer) => layer.id === id);
    if (index < 0) throw new Error(`the renderer has no layer "${id}"`);
    return index;
  };
  // Normals are blended between samples and never repeat past an edge.
  const normalSampler = device.createSampler({
    label: "normals",
    magFilter: "linear",
    minFilter: "linear",
    addressModeU: "clamp-to-edge",
    addressModeV: "clamp-to-edge",
  });
  // What a layer with a grid for the whole box reads before it is given
  // one: a single sample with no value.
  const noGrid = device.createTexture({
    label: "no grid",
    size: [1, 1],
    format: "r16uint",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture: noGrid }, new Uint16Array([GRID_NO_VALUE]), {}, [1, 1]);
  /** The grids the layers have been given, by the layer's id, and the bytes each holds. */
  const boxGrids = new Map<string, { texture: GPUTexture; bytes: number }>();
  const makeFrameBindGroup = () =>
    device.createBindGroup({
      label: "frame",
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        // The shader has the layers' block only if there are layers.
        ...(layers.length > 0 ? [{ binding: 2, resource: { buffer: layerUniforms } }] : []),
        { binding: 0, resource: { buffer: frameUniforms } },
        { binding: 1, resource: normalSampler },
        ...shader.grids.map(({ id, binding }) => ({
          binding,
          resource: (boxGrids.get(id)?.texture ?? noGrid).createView(),
        })),
      ],
    });
  // Made again whenever a layer is given another grid.
  let frameBindGroup = makeFrameBindGroup();
  const tileLayout = pipeline.getBindGroupLayout(1);

  // Every tile of one size has the same triangles, so they share one index
  // buffer. A pyramid's tiles are all one size.
  interface Grid {
    buffer: GPUBuffer;
    count: number;
  }
  const grids = new Map<number, Grid>();
  const gridFor = (size: number): Grid => {
    let grid = grids.get(size);
    if (!grid) {
      const indices = buildGridIndices(size);
      const buffer = device.createBuffer({
        label: `grid indices ${size}`,
        size: indices.byteLength,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(buffer, 0, indices);
      grid = { buffer, count: indices.length };
      grids.set(size, grid);
    }
    return grid;
  };

  /** What a tile has on the GPU. `heights` and `bindGroup` are there while it can be drawn. */
  interface DrawnTile extends TerrainTile {
    heights: GPUTexture | undefined;
    normals: GPUTexture | undefined;
    uniforms: GPUBuffer | undefined;
    bindGroup: GPUBindGroup | undefined;
    grid: Grid;
    coarseness: number;
    /** What `closeCorners` was last told. */
    beyond: Float32Array | undefined;
    /** For each edge, the finest level of normals that is measured across it. See `mendEdges` in edges.ts. */
    mendedFrom: number[];
    /** What makes each layer's picture of the tile, by the layer's id. */
    painters: Map<string, Painter>;
    /** The pictures that are on the GPU now, by the layer's id. */
    pictures: Map<string, GPUTexture>;
    /** What `shadeFrom` was last told. */
    horizon: HeldMap | undefined;
    horizonPart: HorizonPart;
  }

  /** A horizon map as the renderer holds it. */
  interface HeldMap extends HorizonMap {
    view: GPUTextureView;
  }
  // What a tile with no horizon map reads: one place with a level skyline
  // in every direction, in as many layers as a map has.
  const noHorizon = device.createTexture({
    label: "no horizon",
    size: [1, 1, horizonLayers(HORIZON_DIRECTIONS)],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const noHorizonView = noHorizon.createView({ dimension: "2d-array" });

  // What a tile shows of a layer it has no picture for: one clear texel.
  const noPicture = device.createTexture({
    label: "no picture",
    size: [1, 1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const noPictureView = noPicture.createView();

  const uploadPicture = (id: string, painter: Painter): GPUTexture | undefined => {
    const source = painter();
    if (!source) return undefined;
    const size = [source.width, source.height];
    const texture = device.createTexture({
      label: `picture of ${id}`,
      size,
      // The canvas's own numbers, read as they are by `picture_at` in the shader.
      format: "rgba8unorm",
      // Copying from a canvas needs the texture to be a render target.
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    device.queue.copyExternalImageToTexture(
      { source },
      { texture, premultipliedAlpha: true },
      size,
    );
    return texture;
  };
  const pictureBytes = (pictures: Map<string, GPUTexture>): number => {
    let bytes = 0;
    for (const { width, height } of pictures.values())
      bytes += width * height * PICTURE_TEXEL_BYTES;
    return bytes;
  };
  const freePictures = (tile: DrawnTile) => {
    for (const texture of tile.pictures.values()) texture.destroy();
    tile.pictures.clear();
  };

  const uploadHeights = ({ size, stored }: Heightmap): GPUTexture => {
    const texture = device.createTexture({
      label: "heightmap",
      size: [size, size],
      // The 16-bit numbers of the tile's file, as they are. The shader
      // turns one into meters with the tile's base and step, and reads
      // 65,535 as "no data". Half the bytes of a 32-bit float a sample.
      format: "r16uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture }, stored, { bytesPerRow: size * HEIGHT_TEXEL_BYTES }, [
      size,
      size,
    ]);
    return texture;
  };

  const uploadNormals = (heightmap: Heightmap): GPUTexture => {
    const { size } = heightmap;
    // A streamed tile brings its normals, worked out in the decode worker.
    // Anything else has them worked out here, and so does a tile whose
    // normal texture was released and is needed again.
    const layout = normalLayout(size);
    const normals =
      heightmap.normals ?? bakeNormals(heightsInMeters(heightmap), size, heightmap.spacing);
    const texture = device.createTexture({
      label: "normals",
      size: [layout.width, layout.height],
      // Two signed bytes a texel, which the GPU can blend between samples.
      format: "rg8snorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture },
      normals,
      { bytesPerRow: layout.width * NORMAL_TEXEL_BYTES },
      [layout.width, layout.height],
    );
    // The texture is the only copy kept: nothing on the page reads normals.
    heightmap.normals = undefined;
    return texture;
  };

  /** The heights past a tile's corners as the shader reads them. */
  const beyondForShader = (beyond: Float32Array | undefined): Float32Array<ArrayBuffer> => {
    const data = new Float32Array(BEYOND_HEIGHTS).fill(NO_DATA_HEIGHT);
    beyond?.forEach((height, at) => {
      if (!Number.isNaN(height)) data[at] = height;
    });
    return data;
  };

  const uploadUniforms = (
    heightmap: Heightmap,
    options: TileOptions,
    coarseness: number,
    beyond: Float32Array | undefined,
    horizonPart: HorizonPart,
  ): GPUBuffer => {
    const [low, high] = options.colorRange ?? [heightmap.minHeight, heightmap.maxHeight];
    const data = new DataView(new ArrayBuffer(TILE_UNIFORM_SIZE));
    data.setFloat32(0, heightmap.west, true);
    data.setFloat32(4, heightmap.north, true);
    data.setFloat32(8, heightmap.spacing, true);
    data.setUint32(12, heightmap.size, true);
    data.setFloat32(16, low, true);
    data.setFloat32(20, high, true);
    data.setFloat32(24, options.skirt ?? 0, true);
    data.setFloat32(28, heightmap.base, true);
    data.setFloat32(32, heightmap.step, true);
    data.setFloat32(COARSENESS_OFFSET, coarseness, true);
    data.setFloat32(40, options.walls?.floor ?? low, true);
    let walls = 0;
    if (options.walls) {
      walls = WALL_INSIDE;
      options.walls.open.forEach((open, edge) => {
        if (open) walls |= 1 << edge;
      });
    }
    data.setUint32(44, walls, true);
    new Float32Array(data.buffer, BEYOND_OFFSET).set(beyondForShader(beyond));
    new Float32Array(data.buffer, HORIZON_OFFSET).set(horizonPart);
    const uniforms = device.createBuffer({
      label: "tile uniforms",
      size: TILE_UNIFORM_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(uniforms, 0, data);
    return uniforms;
  };

  return {
    layers,
    setLayer(id, strength) {
      layerData[(layerIndex(id) * LAYER_BLOCK_BYTES) / 4] = Math.min(1, Math.max(0, strength));
    },
    layerStrength: (id) => layerData[(layerIndex(id) * LAYER_BLOCK_BYTES) / 4] ?? 0,
    shaderErrors: () => shaderErrors,
    setGrid(id, grid) {
      if (!shader.grids.some((entry) => entry.id === id)) {
        throw new Error(`the renderer has no layer "${id}" with a grid`);
      }
      if (grid) {
        const numbers = grid.stored.length;
        if (numbers < 1 || numbers > GRID_MOST_NUMBERS) {
          throw new Error(
            `a sample of a grid has 1 to ${GRID_MOST_NUMBERS} numbers, not ${numbers}`,
          );
        }
        for (const each of grid.stored) {
          if (each.length === grid.columns * grid.rows) continue;
          throw new Error(
            `a grid of ${grid.columns} by ${grid.rows} has not ${each.length} samples`,
          );
        }
      }
      boxGrids.get(id)?.texture.destroy();
      boxGrids.delete(id);
      // Where the grid lies, beside the layer's strength (`LayerValues` in terrain.wgsl).
      const start = (layerIndex(id) * LAYER_BLOCK_BYTES) / 4;
      layerData.set(grid ? [grid.west, grid.north, grid.spacing] : [0, 0, 0], start + 1);
      if (grid) {
        const count = grid.columns * grid.rows;
        const { format, channels } = gridTexture(grid.stored.length);
        const texture = device.createTexture({
          label: `grid of ${id}`,
          size: [grid.columns, grid.rows],
          // The file's own 16-bit numbers. The shader blends them itself:
          // a GPU does not blend whole numbers, and 65,535 must not be blended.
          // The shader reads whole numbers whatever the count of channels,
          // so one layout serves every grid.
          format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        // A sample's numbers side by side, as the texture holds them.
        let texels = grid.stored[0] ?? new Uint16Array(count);
        if (channels > 1) {
          texels = new Uint16Array(count * channels);
          for (const [channel, each] of grid.stored.entries()) {
            for (let sample = 0; sample < count; sample++) {
              texels[sample * channels + channel] = each[sample] ?? GRID_NO_VALUE;
            }
          }
        }
        const bytes = texels.byteLength;
        device.queue.writeTexture({ texture }, texels, { bytesPerRow: bytes / grid.rows }, [
          grid.columns,
          grid.rows,
        ]);
        boxGrids.set(id, { texture, bytes });
      }
      frameBindGroup = makeFrameBindGroup();
    },
    get gridBytes() {
      let bytes = 0;
      for (const held of boxGrids.values()) bytes += held.bytes;
      return bytes;
    },
    createHorizonMap(skylines) {
      const why = unreadable(skylines);
      if (why) throw new Error(`The shader cannot read a horizon map with ${why}`);
      const { places } = skylines;
      const layers = horizonLayers(skylines.directions);
      const texture = device.createTexture({
        label: "horizon map",
        size: [places, places, layers],
        // The file's own bytes, four directions to a texel, which the GPU
        // blends between places.
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      device.queue.writeTexture(
        { texture },
        horizonTexels(skylines),
        { bytesPerRow: places * 4, rowsPerImage: places },
        [places, places, layers],
      );
      const map: HeldMap = {
        bytes: horizonBytes(places, skylines.directions),
        view: texture.createView({ dimension: "2d-array" }),
        destroy: () => texture.destroy(),
      };
      return map;
    },
    createTile(heightmap, options = {}) {
      const { size } = heightmap;
      const tile: DrawnTile = {
        heightmap,
        heights: undefined,
        normals: undefined,
        uniforms: undefined,
        bindGroup: undefined,
        grid: gridFor(size),
        coarseness: 0,
        beyond: undefined,
        mendedFrom: EDGES.map(() => UNMENDED),
        painters: new Map(),
        pictures: new Map(),
        horizon: undefined,
        horizonPart: WHOLE_MAP,
        get gpuBytes() {
          return (
            (tile.heights ? size * size * HEIGHT_TEXEL_BYTES : 0) +
            (tile.normals ? normalBytes(size) : 0) +
            (tile.uniforms ? TILE_UNIFORM_SIZE : 0) +
            pictureBytes(tile.pictures)
          );
        },
        upload(what) {
          if (tile.bindGroup) return;
          tile.normals ??= uploadNormals(heightmap);
          if (what === "normals") return;
          tile.heights ??= uploadHeights(heightmap);
          tile.uniforms ??= uploadUniforms(
            heightmap,
            options,
            tile.coarseness,
            tile.beyond,
            tile.horizonPart,
          );
          for (const [id, painter] of tile.painters) {
            if (tile.pictures.has(id)) continue;
            const picture = uploadPicture(id, painter);
            if (picture) tile.pictures.set(id, picture);
          }
          tile.bindGroup = device.createBindGroup({
            label: "tile",
            layout: tileLayout,
            entries: [
              { binding: 0, resource: { buffer: tile.uniforms } },
              { binding: 1, resource: tile.heights.createView() },
              { binding: 2, resource: tile.normals.createView() },
              { binding: 3, resource: tile.horizon?.view ?? noHorizonView },
              ...shader.pictures.map(({ id, binding }) => ({
                binding,
                resource: tile.pictures.get(id)?.createView() ?? noPictureView,
              })),
            ],
          });
        },
        release(what) {
          tile.heights?.destroy();
          tile.heights = undefined;
          tile.bindGroup = undefined;
          if (what === "heights") return;
          tile.normals?.destroy();
          tile.normals = undefined;
          tile.uniforms?.destroy();
          tile.uniforms = undefined;
          freePictures(tile);
          heightmap.normals = undefined;
          // Normals that are worked out again start one-sided again.
          tile.mendedFrom = EDGES.map(() => UNMENDED);
        },
        ease(coarseness) {
          if (coarseness === tile.coarseness) return;
          tile.coarseness = coarseness;
          // A tile with no uniform block yet is given the number when it gets one.
          if (!tile.uniforms) return;
          device.queue.writeBuffer(
            tile.uniforms,
            COARSENESS_OFFSET,
            new Float32Array([coarseness]),
          );
        },
        closeCorners(beyond) {
          tile.beyond = beyond;
          // A tile with no uniform block yet is given the heights when it gets one.
          if (!tile.uniforms) return;
          device.queue.writeBuffer(tile.uniforms, BEYOND_OFFSET, beyondForShader(beyond));
        },
        mendEdges(beside) {
          if (!tile.normals) return false;
          const mended = mendEdges(heightmap, beside, tile.mendedFrom);
          tile.mendedFrom = mended.mendedFrom;
          for (const { x, y, width, height, data } of mended.strips) {
            device.queue.writeTexture(
              { texture: tile.normals, origin: [x, y] },
              data,
              { bytesPerRow: width * NORMAL_TEXEL_BYTES },
              [width, height],
            );
          }
          return true;
        },
        paint(layer, painter) {
          if (!shader.pictures.some(({ id }) => id === layer)) {
            throw new Error(`the renderer has no layer "${layer}" with pictures`);
          }
          if (painter) tile.painters.set(layer, painter);
          else tile.painters.delete(layer);
          tile.pictures.get(layer)?.destroy();
          tile.pictures.delete(layer);
          // A tile that is on the GPU is bound again, with the new picture,
          // by the `upload` of its next frame. Its heights stay where they are.
          tile.bindGroup = undefined;
        },
        shadeFrom(map, part = WHOLE_MAP) {
          const held = map as HeldMap | undefined;
          if (held !== tile.horizon) {
            tile.horizon = held;
            // Bound again, with the other map, by the `upload` of its next frame.
            tile.bindGroup = undefined;
          }
          if (part.every((value, at) => value === tile.horizonPart[at])) return;
          tile.horizonPart = part;
          // A tile with no uniform block yet is given the part when it gets one.
          if (!tile.uniforms) return;
          device.queue.writeBuffer(tile.uniforms, HORIZON_OFFSET, new Float32Array(part));
        },
        destroy() {
          tile.release("all");
        },
      };
      return tile;
    },

    render(target, view, tiles) {
      frameData.set(view.viewProjection, 0);
      frameData.set(view.sunDirection, SUN_DIRECTION_OFFSET / Float32Array.BYTES_PER_ELEMENT);
      frameData[SUN_LIGHT_OFFSET / Float32Array.BYTES_PER_ELEMENT] = view.sunLight ?? 1;
      frameData.set(
        view.eye ?? view.morph?.eye ?? [0, 0, 0],
        EYE_OFFSET / Float32Array.BYTES_PER_ELEMENT,
      );
      // 0 puts every point at no distance at all, where nothing is morphed.
      frameData[INVERSE_FULL_DETAIL_DISTANCE_OFFSET / Float32Array.BYTES_PER_ELEMENT] = view.morph
        ? 1 / view.morph.fullDetailDistance
        : 0;
      const shadow = SHADOW_OFFSET / Float32Array.BYTES_PER_ELEMENT;
      if (view.shadow) {
        const bearing = (((view.shadow.azimuth / DEGREES) % 360) + 360) % 360;
        frameData[shadow] = (bearing - HORIZON_FIRST_BEARING) / HORIZON_BEARING_STEP;
        frameData[shadow + 1] = view.shadow.elevation / DEGREES;
        frameData[shadow + 2] = 1;
      } else {
        frameData.fill(0, shadow, shadow + 3);
      }
      device.queue.writeBuffer(frameUniforms, 0, frameData);
      if (layers.length > 0) {
        layers.forEach((layer, index) => {
          const values = layer.values?.() ?? [];
          if (values.length > LAYER_VALUES) {
            throw new Error(`layer "${layer.id}" has more than ${LAYER_VALUES} numbers`);
          }
          const start = (index * LAYER_BLOCK_BYTES) / 4 + 4;
          layerData.fill(0, start, start + LAYER_VALUES);
          layerData.set(values, start);
        });
        device.queue.writeBuffer(layerUniforms, 0, layerData);
      }
      // A tile drawn for the first time, or again after `release`, gets its textures now.
      for (const tile of tiles) tile.upload();

      const encoder = device.createCommandEncoder({ label: "frame" });
      const pass = encoder.beginRenderPass({
        label: "main",
        colorAttachments: [
          {
            view: target.color,
            clearValue: { r: 0.043, g: 0.059, b: 0.078, a: 1 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
        depthStencilAttachment: {
          view: target.depth,
          depthClearValue: DEPTH_CLEAR,
          depthLoadOp: "clear",
          depthStoreOp: "store",
        },
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, frameBindGroup);
      let bound: Grid | undefined;
      for (const tile of tiles as readonly DrawnTile[]) {
        if (tile.grid !== bound) {
          pass.setIndexBuffer(tile.grid.buffer, "uint32");
          bound = tile.grid;
        }
        pass.setBindGroup(1, tile.bindGroup as GPUBindGroup);
        pass.drawIndexed(tile.grid.count);
      }
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
  };
}
