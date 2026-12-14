// Loads a terrain tile: a manifest that says where the tile is and how its
// heights are packed, plus the packed heights. The result is a Heightmap in
// local world coordinates, ready for the renderer.

import type { Heightmap } from "./heightmap";

/** The parts of a tile's manifest.json that the client reads. */
export interface TileManifest {
  name: string;
  /** One sentence on what place the tile shows. */
  description: string;
  /** Samples along each side. */
  size: number;
  /** Meters between neighboring samples. */
  spacing: number;
  /** Map projection of `west` and `north`, for example "EPSG:26912". */
  crs: string;
  /** Easting of column 0 and northing of row 0, in the projection's meters. */
  west: number;
  north: number;
  minHeight: number;
  maxHeight: number;
  heights: {
    file: string;
    compression: string;
    encoding: string;
    byteOrder: string;
    /** height = base + stored value * step, in meters. */
    base: number;
    step: number;
  };
  /** Where the elevation data came from, shown as the credit. */
  source: { product: string; license: string };
}

export interface LoadedTile {
  manifest: TileManifest;
  heightmap: Heightmap;
  /**
   * The map coordinates of the local world origin, which is the tile's
   * center. Map northings here are in the millions of meters, more than a
   * 32-bit float on the GPU can hold to the meter, so the world is measured
   * from a nearby origin instead.
   */
  origin: { easting: number; northing: number };
}

const GZIP_MAGIC = [0x1f, 0x8b];

/**
 * Unpacks gzip data. Some hosts unpack a file on the way to the browser and
 * some hand it over as stored, so the first two bytes decide.
 */
async function gunzipIfNeeded(data: ArrayBuffer): Promise<ArrayBuffer> {
  const head = new Uint8Array(data, 0, Math.min(2, data.byteLength));
  if (head[0] !== GZIP_MAGIC[0] || head[1] !== GZIP_MAGIC[1]) return data;
  const unpacked = new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(unpacked).arrayBuffer();
}

/**
 * Decodes "uint16-row-delta": each stored value is the difference from the
 * sample to its west, so a running sum along the row (wrapping at 65536)
 * gives whole steps above the base height.
 */
export function decodeRowDelta(
  data: ArrayBuffer,
  size: number,
  base: number,
  step: number,
): Float32Array {
  if (data.byteLength !== size * size * 2) {
    throw new Error(`Expected ${size * size * 2} bytes of heights, got ${data.byteLength}`);
  }
  const view = new DataView(data);
  const heights = new Float32Array(size * size);
  for (let row = 0; row < size; row++) {
    let stored = 0;
    for (let column = 0; column < size; column++) {
      const index = row * size + column;
      stored = (stored + view.getUint16(index * 2, true)) & 0xffff;
      heights[index] = base + stored * step;
    }
  }
  return heights;
}

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
}

/** Loads the tile in the folder at `baseUrl` (which ends with a slash). */
export async function loadTile(baseUrl: string): Promise<LoadedTile> {
  const manifest = (await (await fetchOk(`${baseUrl}manifest.json`)).json()) as TileManifest;
  const { size, spacing, heights: packing } = manifest;

  if (packing.encoding !== "uint16-row-delta" || packing.byteOrder !== "little") {
    throw new Error(`Unknown height encoding: ${packing.encoding}, ${packing.byteOrder}`);
  }
  if (packing.compression !== "gzip") {
    throw new Error(`Unknown height compression: ${packing.compression}`);
  }

  const packed = await (await fetchOk(`${baseUrl}${packing.file}`)).arrayBuffer();
  const heights = decodeRowDelta(await gunzipIfNeeded(packed), size, packing.base, packing.step);

  let minHeight = Infinity;
  let maxHeight = -Infinity;
  for (const height of heights) {
    if (height < minHeight) minHeight = height;
    if (height > maxHeight) maxHeight = height;
  }

  const half = ((size - 1) * spacing) / 2;
  return {
    manifest,
    heightmap: { size, spacing, west: -half, north: half, heights, minHeight, maxHeight },
    origin: { easting: manifest.west + half, northing: manifest.north - half },
  };
}
