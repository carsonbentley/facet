// Streams the pyramid: has the tiles a view asks for fetched and decoded off
// the page's thread, hands the renderer what to draw each frame, gives up
// the tiles a view no longer asks for, and keeps loaded tiles inside a
// memory budget by dropping the ones that were used longest ago.

import { LAPTOP_TILE_BUDGET } from "./budget";
import { loadTileInWorker } from "./decode-pool";
import { heightAt } from "./heightmap";
import { tileKey, type Pyramid, type TileId, type TileLoader } from "./pyramid";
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
  memory: TileMemory;
}

/** What the loaded tiles cost, against what they may cost. */
export interface TileMemory {
  /** Tiles held now. */
  tiles: number;
  /** Their bytes, on the CPU and the GPU together. */
  bytes: number;
  /** The most the tiles may take, in bytes. */
  budget: number;
  /** Of the tiles held, how many the latest view used. These are never dropped. */
  inUse: number;
  /** Tiles dropped to stay inside the budget, since the page opened. */
  dropped: number;
}

export interface StreamedTerrain {
  /** Picks the tiles for a view, starts fetching what it lacks, and returns what can be drawn now. */
  frame(view: SelectionView): StreamedFrame;
  /**
   * Ground height at a world position, from the finest tile loaded there.
   * Undefined where no loaded tile has ground. Where a fine tile has been
   * dropped, the answer comes from a coarser one.
   */
  heightAt(x: number, y: number): number | undefined;
  /** Resolves when no fetch is running or waiting. */
  idle(): Promise<void>;
  /** The tiles that failed to load, with the reason. They are not asked for again. */
  failures(): string[];
}

export interface StreamOptions {
  /** How one tile is fetched and decoded. The decode workers when left out. */
  load?: TileLoader;
  /** Skirt depth in cells, in place of SKIRT_CELLS. */
  skirtCells?: number;
  /** The most the loaded tiles may take, in bytes. See budget.ts. */
  budget?: number;
}

/** A loaded tile, and what the budget needs to know about it. */
interface Held {
  id: TileId;
  tile: TerrainTile;
  /** The heights kept on the CPU plus the tile's GPU memory. */
  bytes: number;
  /** The number of the latest frame that used the tile. */
  lastUsed: number;
}

/** `onChange` is called whenever a tile arrives or fails, so the page can draw again. */
export function createStreamedTerrain(
  pyramid: Pyramid,
  renderer: TerrainRenderer,
  onChange: () => void,
  {
    load = loadTileInWorker,
    skirtCells = SKIRT_CELLS,
    budget = LAPTOP_TILE_BUDGET,
  }: StreamOptions = {},
): StreamedTerrain {
  const { manifest } = pyramid;
  const colorRange = [manifest.minHeight, manifest.maxHeight] as const;
  const ready = new Map<string, Held>();
  /** Bytes of every tile in `ready`. */
  let heldBytes = 0;
  let dropped = 0;
  /** Counts the views drawn. A tile used by the latest one carries this number. */
  let frameNumber = 0;
  const failed = new Map<string, string>();
  /** The tiles on their way, each with the means to give it up. */
  const fetching = new Map<string, AbortController>();
  /** What the latest view wants and has not been started, most important first. */
  let wanted: TileId[] = [];
  let idleWaiters: (() => void)[] = [];

  const settleIfIdle = () => {
    if (fetching.size > 0 || wanted.length > 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters = [];
  };

  /**
   * Run once a view. Drops tiles until the rest fit the budget: the one
   * used longest ago first, and of tiles last used together, the finest
   * first, because a view that comes back is whole again as soon as its
   * coarse tiles are.
   *
   * A tile the latest view used is never dropped. That covers what is on
   * screen, the coarser tiles above it that selection walks through, and
   * tiles that have arrived and wait for the rest of their four. If those
   * alone pass the budget, the total stays over it until the view moves on.
   */
  const trim = () => {
    if (heldBytes <= budget) return;
    const idle = [...ready.entries()]
      .filter(([, held]) => held.lastUsed < frameNumber)
      .sort(([, a], [, b]) => a.lastUsed - b.lastUsed || a.id.level - b.id.level);
    for (const [key, held] of idle) {
      if (heldBytes <= budget) break;
      held.tile.destroy();
      ready.delete(key);
      heldBytes -= held.bytes;
      dropped++;
    }
  };

  const start = (id: TileId) => {
    const key = tileKey(id);
    const controller = new AbortController();
    fetching.set(key, controller);
    load(pyramid, id, controller.signal)
      .then((heightmap) => {
        // A tile given up is not kept, even if it arrived all the same.
        if (controller.signal.aborted) return;
        const skirt = skirtCells * heightmap.spacing;
        const tile = renderer.createTile(heightmap, { colorRange, skirt });
        const bytes = heightmap.heights.byteLength + tile.gpuBytes;
        // The latest view asked for it, so it counts as used by that view.
        ready.set(key, { id, tile, bytes, lastUsed: frameNumber });
        heldBytes += bytes;
      })
      .catch((error: unknown) => {
        // Giving a tile up is not a failure. It is asked for again if a view wants it.
        if (controller.signal.aborted) return;
        // The coarser tile above stays on screen in its place.
        console.warn(`Could not load terrain tile ${key}.`, error);
        failed.set(key, String(error));
      })
      .finally(() => {
        // A tile given up has left `fetching` already, and may be on its way again.
        if (controller.signal.aborted) return;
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
      frameNumber++;
      // Selection asks only about tiles this view needs: the ones it draws,
      // the coarser ones it walks through to reach them, and the children
      // of a tile it is about to replace. Each question is taken as a use.
      const selection = selectTiles(pyramid, view, (id) => {
        const held = ready.get(tileKey(id));
        if (!held) return undefined;
        held.lastUsed = frameNumber;
        return [held.tile.heightmap.minHeight, held.tile.heightmap.maxHeight];
      });
      trim();
      // Each view replaces the waiting list, so tiles the camera has moved
      // away from are not fetched. One already on its way is given up, which
      // frees its place for a tile this view does want.
      const lacking = selection.fetch.filter((id) => !failed.has(tileKey(id)));
      const lackingKeys = new Set(lacking.map(tileKey));
      for (const [key, controller] of fetching) {
        if (lackingKeys.has(key)) continue;
        fetching.delete(key);
        controller.abort();
      }
      wanted = lacking.filter((id) => !fetching.has(tileKey(id)));
      pump();
      settleIfIdle();

      const drawnByLevel: number[] = [];
      for (const { level } of selection.draw) drawnByLevel[level] = (drawnByLevel[level] ?? 0) + 1;
      return {
        tiles: selection.draw.map((id) => (ready.get(tileKey(id)) as Held).tile),
        ids: selection.draw,
        drawnByLevel: Array.from(drawnByLevel, (count) => count ?? 0),
        waiting: lacking.length,
        memory: {
          tiles: ready.size,
          bytes: heldBytes,
          budget,
          inUse: [...ready.values()].filter((held) => held.lastUsed === frameNumber).length,
          dropped,
        },
      };
    },
    heightAt(x, y) {
      const levels = manifest.levels.map(({ level }) => level).sort((a, b) => a - b);
      for (const level of levels) {
        const held = ready.get(tileKey(pyramid.tileAt(level, x, y)));
        const height = held && heightAt(held.tile.heightmap, x, y);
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
