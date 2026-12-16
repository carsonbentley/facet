// Streams the pyramid: keeps the tiles that have been loaded, fetches the
// ones a view asks for, and hands the renderer what to draw each frame.

import { heightAt, type Heightmap } from "./heightmap";
import { loadPyramidTile, tileKey, type Pyramid, type TileId } from "./pyramid";
import type { TerrainRenderer, TerrainTile } from "./renderer";
import { selectTiles, type SelectionView } from "./select";

/** Tiles fetched at once. Browsers allow about this many connections to one host. */
const MAX_FETCHES = 6;
/**
 * How far a tile's skirt hangs below its edge, in the tile's own cells. A
 * neighbor one level coarser can miss the tile's edge by the height its
 * skipped samples differ from a straight line, which is well under this.
 */
export const SKIRT_CELLS = 4;

export interface StreamedFrame {
  /** What to draw now. */
  tiles: TerrainTile[];
  /** The addresses of those tiles, in the same order. */
  ids: TileId[];
  /** How many tiles are drawn at each level. Index 0 is the finest. */
  drawnByLevel: number[];
  /** Tiles this view still waits for. 0 means the picture is final. */
  waiting: number;
}

export interface StreamedTerrain {
  /** Picks the tiles for a view, starts fetching what it lacks, and returns what can be drawn now. */
  frame(view: SelectionView): StreamedFrame;
  /**
   * Ground height at a world position, from the finest tile loaded there.
   * Undefined where no loaded tile has ground.
   */
  heightAt(x: number, y: number): number | undefined;
  /** Resolves when no fetch is running or waiting. */
  idle(): Promise<void>;
  /** The tiles that failed to load, with the reason. They are not asked for again. */
  failures(): string[];
}

export type TileLoader = (pyramid: Pyramid, id: TileId) => Promise<Heightmap>;

export interface StreamOptions {
  /** How one tile is fetched and decoded. */
  load?: TileLoader;
  /** Skirt depth in cells, in place of SKIRT_CELLS. */
  skirtCells?: number;
}

/** `onChange` is called whenever a tile arrives or fails, so the page can draw again. */
export function createStreamedTerrain(
  pyramid: Pyramid,
  renderer: TerrainRenderer,
  onChange: () => void,
  { load = loadPyramidTile, skirtCells = SKIRT_CELLS }: StreamOptions = {},
): StreamedTerrain {
  const { manifest } = pyramid;
  const colorRange = [manifest.minHeight, manifest.maxHeight] as const;
  const ready = new Map<string, TerrainTile>();
  const failed = new Map<string, string>();
  const fetching = new Set<string>();
  /** What the latest view wants and has not been started, most important first. */
  let wanted: TileId[] = [];
  let idleWaiters: (() => void)[] = [];

  const settleIfIdle = () => {
    if (fetching.size > 0 || wanted.length > 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters = [];
  };

  const start = (id: TileId) => {
    const key = tileKey(id);
    fetching.add(key);
    load(pyramid, id)
      .then((heightmap) => {
        const skirt = skirtCells * heightmap.spacing;
        ready.set(key, renderer.createTile(heightmap, { colorRange, skirt }));
      })
      .catch((error: unknown) => {
        // The coarser tile above stays on screen in its place.
        console.warn(`Could not load terrain tile ${key}.`, error);
        failed.set(key, String(error));
      })
      .finally(() => {
        fetching.delete(key);
        pump();
        onChange();
        settleIfIdle();
      });
  };

  const pump = () => {
    while (fetching.size < MAX_FETCHES && wanted.length > 0) {
      const id = wanted.shift() as TileId;
      if (!fetching.has(tileKey(id))) start(id);
    }
  };

  return {
    frame(view) {
      const selection = selectTiles(pyramid, view, (id) => {
        const tile = ready.get(tileKey(id));
        return tile && [tile.heightmap.minHeight, tile.heightmap.maxHeight];
      });
      // Each view replaces the waiting list, so tiles the camera has moved
      // away from are not fetched. Fetches already running are left to finish.
      const lacking = selection.fetch.filter((id) => !failed.has(tileKey(id)));
      wanted = lacking.filter((id) => !fetching.has(tileKey(id)));
      pump();
      settleIfIdle();

      const drawnByLevel: number[] = [];
      for (const { level } of selection.draw) drawnByLevel[level] = (drawnByLevel[level] ?? 0) + 1;
      return {
        tiles: selection.draw.map((id) => ready.get(tileKey(id)) as TerrainTile),
        ids: selection.draw,
        drawnByLevel: Array.from(drawnByLevel, (count) => count ?? 0),
        waiting: lacking.length,
      };
    },
    heightAt(x, y) {
      const levels = manifest.levels.map(({ level }) => level).sort((a, b) => a - b);
      for (const level of levels) {
        const tile = ready.get(tileKey(pyramid.tileAt(level, x, y)));
        const height = tile && heightAt(tile.heightmap, x, y);
        if (height !== undefined) return height;
      }
      return undefined;
    },
    idle: () =>
      new Promise((resolve) => {
        idleWaiters.push(resolve);
        settleIfIdle();
      }),
    failures: () => [...failed].map(([key, reason]) => `${key}: ${reason}`),
  };
}
