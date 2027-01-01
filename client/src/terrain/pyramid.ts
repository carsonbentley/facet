// The terrain pyramid of ADR 010 as the client sees it: a manifest that
// lists which tiles exist at each level of detail, and where each tile sits
// in the world. Level 0 is the finest. Each level above doubles the spacing.

import { fetchTile, type DecodedTile } from "./fht1";
import type { Heightmap } from "./heightmap";

/** The parts of a pyramid's manifest.json that the client reads. */
export interface PyramidManifest {
  format: string;
  /** The name of this build of the terrain, and one hash over all its tiles. Horizon files say which terrain they are of by these. */
  version?: string;
  tilesSha256?: string;
  crs: string;
  /** Map coordinates of the pyramid's north-west sample. Columns count east, rows south. */
  origin: { easting: number; northing: number };
  /** Samples along each side of every tile. Neighbors share their edge samples. */
  tileSamples: number;
  /** A tile's file under the manifest's folder, with {level}, {column} and {row} to fill in. */
  tilePath: string;
  encoding: string;
  /** The rectangle that was built, in map coordinates. Coarse tiles reach beyond it. */
  built: { title?: string; west: number; east: number; north: number; south: number };
  /** Lowest and highest ground anywhere in the pyramid, in meters. */
  minHeight: number;
  maxHeight: number;
  license: string;
  levels: {
    level: number;
    /** Meters between samples. */
    spacing: number;
    /** The tiles that exist at this level, as [column, row]. */
    tiles: [number, number][];
  }[];
}

/** A tile's address: its level, and its column and row counted in that level's tiles. */
export interface TileId {
  level: number;
  column: number;
  row: number;
}

/** Where a tile is in the world: its north-west sample, and how far it reaches east and south. */
export interface TileFootprint {
  west: number;
  north: number;
  /** Meters between samples. */
  spacing: number;
  /** Meters along each side. */
  side: number;
}

export interface Pyramid {
  manifest: PyramidManifest;
  /**
   * The map coordinates of the local world origin, the middle of the built
   * area. Map northings are in the millions of meters, more than a 32-bit
   * float on the GPU holds to the meter, so the world is measured from here.
   */
  worldOrigin: { easting: number; northing: number };
  /** The built area in world coordinates, as a square that holds all of it. */
  extent: Pick<Heightmap, "size" | "spacing" | "west" | "north" | "minHeight" | "maxHeight">;
  /**
   * The built area itself in world coordinates. The whole range is two and
   * a half times as long as it is wide, so the square of `extent` reaches
   * far past it to the east.
   */
  bounds: { west: number; east: number; south: number; north: number };
  /** The tiles of the coarsest level, where selection starts. */
  roots: TileId[];
  /** Whether the manifest lists a tile. A tile with no ground in it was never written. */
  has(id: TileId): boolean;
  footprint(id: TileId): TileFootprint;
  /** The address of the tile of a level that holds a world position. */
  tileAt(level: number, x: number, y: number): TileId;
  url(id: TileId): string;
}

const FORMAT = "facet-terrain/1";
const ENCODING = "FHT1";

/** A tile's address as text, for use as a map key. */
export function tileKey(id: TileId): string {
  return `${id.level}/${id.column}/${id.row}`;
}

/** The four tiles one level finer that cover the same ground. Some may not exist. */
export function childrenOf(id: TileId): TileId[] {
  const level = id.level - 1;
  const column = id.column * 2;
  const row = id.row * 2;
  return [
    { level, column, row },
    { level, column: column + 1, row },
    { level, column, row: row + 1 },
    { level, column: column + 1, row: row + 1 },
  ];
}

/** Builds the pyramid's lookups from its manifest. `baseUrl` ends with a slash. */
export function createPyramid(manifest: PyramidManifest, baseUrl: string): Pyramid {
  if (manifest.format !== FORMAT || manifest.encoding !== ENCODING) {
    throw new Error(`Unknown terrain format: ${manifest.format}, ${manifest.encoding}`);
  }
  const { origin, built, tileSamples, levels } = manifest;
  const cells = tileSamples - 1;
  const existing = new Set<string>();
  for (const { level, tiles } of levels) {
    for (const [column, row] of tiles) existing.add(tileKey({ level, column, row }));
  }
  const top = levels.reduce((a, b) => (b.level > a.level ? b : a));

  // Whole meters, so world coordinates of samples stay exact in 32 bits.
  const worldOrigin = {
    easting: Math.round((built.west + built.east) / 2),
    northing: Math.round((built.south + built.north) / 2),
  };
  const side = Math.max(built.east - built.west, built.north - built.south);

  return {
    manifest,
    worldOrigin,
    extent: {
      size: side + 1,
      spacing: 1,
      west: built.west - worldOrigin.easting,
      north: built.north - worldOrigin.northing,
      minHeight: manifest.minHeight,
      maxHeight: manifest.maxHeight,
    },
    bounds: {
      west: built.west - worldOrigin.easting,
      east: built.east - worldOrigin.easting,
      south: built.south - worldOrigin.northing,
      north: built.north - worldOrigin.northing,
    },
    roots: top.tiles.map(([column, row]) => ({ level: top.level, column, row })),
    has: (id) => existing.has(tileKey(id)),
    footprint({ level, column, row }) {
      const spacing = 2 ** level;
      const tileSide = cells * spacing;
      return {
        west: origin.easting + column * tileSide - worldOrigin.easting,
        north: origin.northing - row * tileSide - worldOrigin.northing,
        spacing,
        side: tileSide,
      };
    },
    tileAt(level, x, y) {
      const tileSide = cells * 2 ** level;
      return {
        level,
        column: Math.floor((x + worldOrigin.easting - origin.easting) / tileSide),
        row: Math.floor((origin.northing - y - worldOrigin.northing) / tileSide),
      };
    },
    url: ({ level, column, row }) =>
      baseUrl +
      manifest.tilePath
        .replace("{level}", String(level))
        .replace("{column}", String(column))
        .replace("{row}", String(row)),
  };
}

async function fetchOk(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
}

/** Fetches the manifest in the folder at `baseUrl` (which ends with a slash). */
export async function loadPyramid(baseUrl: string): Promise<Pyramid> {
  const manifest = (await (await fetchOk(`${baseUrl}manifest.json`)).json()) as PyramidManifest;
  return createPyramid(manifest, baseUrl);
}

/** A decoded tile as a heightmap in world coordinates. */
export function placeTile(pyramid: Pyramid, id: TileId, tile: DecodedTile): Heightmap {
  if (tile.size !== pyramid.manifest.tileSamples) {
    throw new Error(`Tile ${tileKey(id)} has ${tile.size} samples a side`);
  }
  const { west, north, spacing } = pyramid.footprint(id);
  return {
    size: tile.size,
    spacing,
    west,
    north,
    stored: tile.stored,
    base: tile.base,
    step: tile.step,
    minHeight: tile.minHeight,
    maxHeight: tile.maxHeight,
    missing: tile.missing,
  };
}

/**
 * How one tile is fetched and decoded. Aborting `signal` gives the tile up:
 * the promise then rejects, and the download stops if it can be stopped.
 */
export type TileLoader = (pyramid: Pyramid, id: TileId, signal?: AbortSignal) => Promise<Heightmap>;

/**
 * Fetches and decodes one tile on the calling thread. The page streams
 * through the workers of decode-pool.ts and keeps this for when they
 * cannot be started.
 */
export const loadPyramidTile: TileLoader = async (pyramid, id, signal) =>
  placeTile(pyramid, id, await fetchTile(pyramid.url(id), signal));
