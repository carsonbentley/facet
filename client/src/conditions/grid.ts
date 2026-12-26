// Reads a conditions grid file of ADR 028. `FCG1` is eight bytes of
// header, then the samples of the whole box packed as a terrain tile's
// are. `FCG2` holds several such grids of one shape, one after another,
// for a layer with more than one number at a sample: the wind's part to
// the east, its part to the north and the gust (ADR 029). A grid always
// spans the box, so where it lies follows from its own counts of columns
// and rows.

import { unpackSamples, unwrapTile } from "../terrain/fht1";

const HEADER_BYTES = 8;
const MAGIC = [0x46, 0x43, 0x47, 0x31]; // "FCG1"
/** The header of a file of several grids: two more bytes, which say how many. */
const HEADER_BYTES_MANY = 10;
const MAGIC_MANY = [0x46, 0x43, 0x47, 0x32]; // "FCG2"

/**
 * The box every conditions grid spans, in map coordinates (UTM 12N,
 * meters): the built area of the terrain. Also BOX_WEST and the rest in
 * pipeline/conditions/snapshot_grid.py.
 */
export const BOX = { west: 418_000, east: 466_000, south: 4_465_000, north: 4_588_000 } as const;

export interface ConditionsGrid {
  columns: number;
  rows: number;
  /** Row by row from the north-west corner. 65,535 where there is no value. */
  stored: Uint16Array;
  /** The least and greatest value in the grid: 65,535 and 0 if no sample has one. */
  least: number;
  most: number;
  /** How many samples have no value. */
  missing: number;
}

/** Decodes a grid's bytes, after any compression has been removed. */
export function decodeGrid(bytes: Uint8Array): ConditionsGrid {
  if (bytes.byteLength < HEADER_BYTES || !MAGIC.every((byte, i) => bytes[i] === byte)) {
    throw new Error("Not a conditions grid: the file does not start with FCG1");
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, HEADER_BYTES);
  const columns = header.getUint16(4, true);
  const rows = header.getUint16(6, true);
  const count = columns * rows;
  if (columns < 2 || rows < 2) {
    throw new Error(`A grid of ${columns} by ${rows} cannot span the box`);
  }
  if (bytes.byteLength !== HEADER_BYTES + 2 * count) {
    throw new Error(`A ${columns} by ${rows} grid cannot be ${bytes.byteLength} bytes long`);
  }
  const samples = unpackSamples(
    bytes.subarray(HEADER_BYTES, HEADER_BYTES + count),
    bytes.subarray(HEADER_BYTES + count),
    columns,
    rows,
  );
  return { columns, rows, ...samples };
}

/**
 * Decodes the bytes of a file of either version, after any compression
 * has been removed: the grids in the file's order, all of one shape. An
 * `FCG1` file gives one.
 */
export function decodeGrids(bytes: Uint8Array): ConditionsGrid[] {
  if (bytes.byteLength < HEADER_BYTES_MANY || !MAGIC_MANY.every((byte, i) => bytes[i] === byte)) {
    return [decodeGrid(bytes)];
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, HEADER_BYTES_MANY);
  const columns = header.getUint16(4, true);
  const rows = header.getUint16(6, true);
  const grids = header.getUint16(8, true);
  const count = columns * rows;
  if (columns < 2 || rows < 2) {
    throw new Error(`A grid of ${columns} by ${rows} cannot span the box`);
  }
  if (grids < 1 || bytes.byteLength !== HEADER_BYTES_MANY + grids * 2 * count) {
    throw new Error(
      `${grids} grids of ${columns} by ${rows} cannot be ${bytes.byteLength} bytes long`,
    );
  }
  return Array.from({ length: grids }, (_, grid) => {
    const start = HEADER_BYTES_MANY + grid * 2 * count;
    const samples = unpackSamples(
      bytes.subarray(start, start + count),
      bytes.subarray(start + count, start + 2 * count),
      columns,
      rows,
    );
    return { columns, rows, ...samples };
  });
}

async function fetchBytes(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return unwrapTile(await response.arrayBuffer());
}

/** Fetches a file of one grid and decodes it. Aborting `signal` stops the download. */
export async function fetchGrid(url: string, signal?: AbortSignal): Promise<ConditionsGrid> {
  return decodeGrid(await fetchBytes(url, signal));
}

/** Fetches a file of either version and decodes every grid in it. */
export async function fetchGrids(url: string, signal?: AbortSignal): Promise<ConditionsGrid[]> {
  return decodeGrids(await fetchBytes(url, signal));
}

/**
 * Where a grid lies in the page's world, which is measured from
 * `worldOrigin` on the map: its north-west sample and the meters between
 * its samples. The first and last samples lie on the box's edges.
 */
export function placeInWorld(
  grid: Pick<ConditionsGrid, "columns" | "rows">,
  worldOrigin: { easting: number; northing: number },
): { west: number; north: number; spacing: number } {
  const spacing = (BOX.east - BOX.west) / (grid.columns - 1);
  // One spacing both ways: a grid of another shape than the box is not a grid of the box.
  if (Math.abs((grid.rows - 1) * spacing - (BOX.north - BOX.south)) > 1) {
    throw new Error(`A grid of ${grid.columns} by ${grid.rows} does not span the box`);
  }
  return {
    west: BOX.west - worldOrigin.easting,
    north: BOX.north - worldOrigin.northing,
    spacing,
  };
}

/**
 * Grid files by their address, the last `keep` that were asked for. A
 * snapshot never changes (ADR 014), so one that is held is never fetched
 * again, and dragging the slider back costs nothing. One that failed to
 * load is not kept, so that asking again tries again. `fetcher` says how
 * a file is read: `fetchGrid` for a layer of one number, `fetchGrids` for
 * a layer of several.
 */
export function createGridCache<Held>(
  keep: number,
  fetcher: (url: string) => Promise<Held>,
): { get(url: string): Promise<Held>; readonly size: number } {
  const held = new Map<string, Promise<Held>>();
  return {
    get(url) {
      let grid = held.get(url);
      // Asked for again: moved to the end, the last to be dropped.
      held.delete(url);
      if (!grid) {
        grid = fetcher(url);
        grid.catch(() => {
          if (held.get(url) === grid) held.delete(url);
        });
      }
      held.set(url, grid);
      for (const oldest of held.keys()) {
        if (held.size <= keep) break;
        held.delete(oldest);
      }
      return grid;
    },
    get size() {
      return held.size;
    },
  };
}
