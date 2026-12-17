// Streams the pyramid: has the tiles a view asks for fetched and decoded off
// the page's thread, hands the renderer what to draw each frame, gives up
// the tiles a view no longer asks for, and keeps loaded tiles inside a
// memory budget: a tile has textures only while it is being drawn or was
// lately, and the tiles used longest ago are dropped.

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
/**
 * A tile the view uses but does not draw is a coarser one above the tiles
 * on screen. After this many frames off screen its heightmap texture is
 * freed. That texture is a copy of the heights the tile keeps on the CPU,
 * so it is back in one texture write when the tile is drawn again. While
 * the camera moves, the tiles just above the drawn ones go on and off
 * screen every few frames, and those keep theirs. Half a second of frames.
 */
export const IDLE_FRAMES = 30;
/**
 * After this many frames off screen the normal texture is freed as well.
 * Bringing it back means working the normals out again, about 3 ms on the
 * page's thread, so only a tile that has stayed off screen for a long
 * while loses it: the coarse tiles far above what is drawn. Ten seconds
 * of frames.
 */
export const LONG_IDLE_FRAMES = 600;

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
  /** Of those bytes, the ones of tiles the latest view used. */
  inUseBytes: number;
  /** Of the tiles held, how many have their textures on the GPU and can be drawn as they are. */
  textured: number;
  /** The most the tiles may take, in bytes. */
  budget: number;
  /** Of the tiles held, how many the latest view used. These are never dropped. */
  inUse: number;
  /** Tiles dropped to stay inside the budget, since the page opened. */
  dropped: number;
  /** Times a tile's normals were worked out again to draw it after they were freed, since the page opened. */
  remade: number;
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
  /** Frames off screen before a tile in use loses its heightmap texture, in place of IDLE_FRAMES. */
  idleFrames?: number;
  /** Frames off screen before it loses its normals too, in place of LONG_IDLE_FRAMES. */
  longIdleFrames?: number;
}

/** A loaded tile, and what the budget needs to know about it. */
interface Held {
  id: TileId;
  tile: TerrainTile;
  /** The number of the latest frame that used the tile. */
  lastUsed: number;
  /** The number of the latest frame that drew it, or of the frame it arrived in. */
  lastDrawn: number;
  /** True until the tile's textures are first made. */
  fresh: boolean;
  /** What has been freed of its textures since it was last drawn. */
  released: "nothing" | "heights" | "all";
}

/**
 * What a tile takes now: its heights on the CPU, its normals while they
 * wait to be uploaded, and whatever it has on the GPU.
 */
function bytesOf({ tile }: Held): number {
  const { stored, normals } = tile.heightmap;
  return stored.byteLength + (normals?.byteLength ?? 0) + tile.gpuBytes;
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
    idleFrames = IDLE_FRAMES,
    longIdleFrames = LONG_IDLE_FRAMES,
  }: StreamOptions = {},
): StreamedTerrain {
  const { manifest } = pyramid;
  const colorRange = [manifest.minHeight, manifest.maxHeight] as const;
  const ready = new Map<string, Held>();
  let dropped = 0;
  let remade = 0;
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

  const release = (held: Held, what: "heights" | "all") => {
    held.tile.release(what);
    held.released = what;
  };

  /**
   * Run once a view, after the tiles it draws have their textures.
   *
   * First, a tile the view uses and has not drawn for a while loses its
   * heightmap texture, and after a long while its normals. Its heights
   * stay.
   *
   * Then, if the total is over the budget, tiles are dropped until it is
   * not: the one used longest ago first, and of tiles last used together,
   * the finest first, because a view that comes back is whole again as
   * soon as its coarse tiles are.
   *
   * A tile the latest view used is never dropped. That covers what is on
   * screen, the coarser tiles above it that selection walks through, and
   * tiles that have arrived and wait for the rest of their four. If those
   * alone pass the budget, the ones that are not on screen lose their
   * textures at once, however lately they were drawn. If that is not
   * enough the total stays over the budget until the view moves on.
   */
  const trim = () => {
    let total = 0;
    for (const held of ready.values()) {
      if (held.lastUsed === frameNumber) {
        const offScreen = frameNumber - held.lastDrawn;
        if (offScreen > longIdleFrames && held.released !== "all") release(held, "all");
        else if (offScreen > idleFrames && held.released === "nothing") release(held, "heights");
      }
      total += bytesOf(held);
    }
    if (total <= budget) return;
    const idle = [...ready.entries()]
      .filter(([, held]) => held.lastUsed < frameNumber)
      .sort(([, a], [, b]) => a.lastUsed - b.lastUsed || a.id.level - b.id.level);
    for (const [key, held] of idle) {
      if (total <= budget) return;
      total -= bytesOf(held);
      held.tile.destroy();
      ready.delete(key);
      dropped++;
    }
    // The view alone is over the budget. The cheap half goes first.
    for (const what of ["heights", "all"] as const) {
      for (const held of ready.values()) {
        if (total <= budget) return;
        if (held.lastDrawn === frameNumber || held.released === what) continue;
        total -= bytesOf(held);
        release(held, what);
        total += bytesOf(held);
      }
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
        // The latest view asked for it, so it counts as used by that view.
        // Its textures are made in the next frame that asks about it.
        ready.set(key, {
          id,
          tile,
          lastUsed: frameNumber,
          lastDrawn: frameNumber,
          fresh: true,
          released: "nothing",
        });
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
      // What is drawn has its textures before memory is counted. A tile
      // that came back on screen gets again what it had lost.
      for (const id of selection.draw) {
        const held = ready.get(tileKey(id)) as Held;
        held.lastDrawn = frameNumber;
        if (held.released === "all") remade++;
        held.released = "nothing";
        held.fresh = false;
        held.tile.upload();
      }
      // A tile that has arrived and that this view still asks about is
      // uploaded now, though it may wait a frame or two for the rest of its
      // four. Otherwise all four would be uploaded in the frame they go on
      // screen, and that frame would be late. A tile the view has stopped
      // asking about is not uploaded at all.
      for (const held of ready.values()) {
        if (!held.fresh || held.lastUsed !== frameNumber) continue;
        held.fresh = false;
        held.tile.upload();
      }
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
      let bytes = 0;
      let inUse = 0;
      let inUseBytes = 0;
      let textured = 0;
      for (const held of ready.values()) {
        const tileBytes = bytesOf(held);
        bytes += tileBytes;
        if (!held.fresh && held.released === "nothing") textured++;
        if (held.lastUsed !== frameNumber) continue;
        inUse++;
        inUseBytes += tileBytes;
      }
      return {
        tiles: selection.draw.map((id) => (ready.get(tileKey(id)) as Held).tile),
        ids: selection.draw,
        drawnByLevel: Array.from(drawnByLevel, (count) => count ?? 0),
        waiting: lacking.length,
        memory: {
          tiles: ready.size,
          bytes,
          inUseBytes,
          textured,
          budget,
          inUse,
          dropped,
          remade,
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
