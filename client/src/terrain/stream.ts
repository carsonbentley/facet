// Streams the pyramid: has the tiles a view asks for fetched and decoded off
// the page's thread, hands the renderer what to draw each frame, gives up
// the tiles a view no longer asks for, and keeps loaded tiles inside a
// memory budget: a tile has textures only while it is being drawn or was
// lately, and the tiles used longest ago are dropped. A finer tile that goes
// on screen late is eased in from the shape of the tile it replaces. The
// normals on a tile's edges are measured again across the edge once the
// tile on the other side is loaded. A tile that lost its normals has them
// worked out again off the page's thread before it is back on screen.

import { LAPTOP_TILE_BUDGET } from "./budget";
import { CORNERS, groundBeyond } from "./corners";
import { bakeNormalsInWorker, loadTileInWorker, type NormalBaker } from "./decode-pool";
import { coarsenessAfter, EASE_MS } from "./ease";
import { EDGES, finestMendable } from "./edges";
import type { SkylineLoader } from "./fhz1";
import { heightAt, type Heightmap } from "./heightmap";
import {
  createHorizonMaps,
  type HorizonMaps,
  type HorizonSource,
  type HorizonUse,
} from "./horizons";
import { normalBytes } from "./normals";
import { tileKey, type Pyramid, type TileId, type TileLoader } from "./pyramid";
import type { TerrainRenderer, TerrainTile } from "./renderer";
import { AHEAD_MARGIN, selectTiles, type SelectionView } from "./select";

/** Tiles fetched at once. Browsers allow about this many connections to one host. */
const MAX_FETCHES = 6;
/**
 * How far a tile's skirt hangs below its edge, in the tile's own cells. A
 * neighbor one level coarser can miss the tile's edge by the height its
 * skipped samples differ from a straight line, which is well under this.
 */
export const SKIRT_CELLS = 4;

/**
 * How far below the pyramid's lowest ground the floor is, as a share of
 * the height between its lowest and its highest. Where the ground ends, a
 * wall closes it down to the floor.
 */
export const FLOOR_BELOW = 0.1;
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
 * After this many frames in which the tile was neither on screen nor
 * close to being (`soon` in select.ts), the normal texture is freed as
 * well. Bringing it back means working the normals out again, about 3 ms
 * in a decode worker, so only a tile that has stayed away for a long while
 * loses it: the coarse tiles far above what is drawn. Ten seconds of
 * frames.
 */
export const LONG_IDLE_FRAMES = 600;
/**
 * Edge normals are measured again (edges.ts) only while a frame has spent
 * less than this many milliseconds on its tiles, uploads included. The
 * rest is left to the next frame, the tiles on screen first. A tile that
 * arrives gives work to itself and to each tile beside it, about 0.15 ms
 * for a tile's four edges once the browser has compiled the code and
 * several times that before, and up to six tiles arrive in a frame, each
 * with an upload of its own. A tile that waits keeps the faint line this
 * removes until its turn, a few frames later.
 */
export const MEND_MS_PER_FRAME = 1;
/**
 * The camera's speed is its move over the latest views this many
 * milliseconds back. Long enough to take in a few frames, and the frames
 * drawn for a tile that arrived, in which the camera has not moved. Short
 * enough that a pan that has stopped stops asking ahead.
 */
export const SPEED_OVER_MS = 150;
/**
 * A tile is taken to be on its way for as long as the slowest of this many
 * latest ones was. One slow tile is then remembered for a few tiles, and a
 * connection that has got better is believed soon.
 */
export const TILE_TIMES_KEPT = 8;
/**
 * The camera is taken to move for this many times as long as a tile is on
 * its way. A tile also waits its turn behind the six being fetched, and
 * the next one may be slower than the last. Chosen from a measured pan:
 * see "Asked for where the camera will be" in
 * docs/architecture/renderer/streaming.md.
 */
export const LEAD_SLACK = 1.5;
/**
 * The camera is never taken to be more than this many milliseconds of its
 * move ahead of where it is, however long tiles take. Past about a second
 * a pan is as likely to have turned or stopped as to have carried on.
 */
export const MAX_LEAD_MS = 1000;
/**
 * A camera coming down is never taken to be more than this share of the
 * way to the nearest ground on screen. A zoom slows as it closes in, and
 * its speed carried on in a straight line would put the camera under the
 * ground.
 */
export const MAX_LEAD_DOWN = 0.5;
/**
 * The tiles asked for on the camera's way are in use, and count against
 * the budget like the view's own. A view that fills its budget loses
 * textures it is about to draw with, and every tile it lets go of is
 * dropped at once and fetched again if it is wanted a moment later. Both
 * cost more than a late tile does. So the way is taken at a share of its
 * length that goes down fast while the view uses more than the first share
 * of the budget, comes back slowly while it uses less than the second, and
 * stays as it is between the two, where it settles. A phone, whose low
 * views nearly fill its budget by themselves, asks ahead only where it
 * looks down.
 */
export const LEAD_LESS_FROM = 0.85;
export const LEAD_MORE_BELOW = 0.7;
/** How much of its full length the way loses or gains in a frame. */
export const LEAD_LESS_STEP = 0.05;
export const LEAD_MORE_STEP = 0.01;
/**
 * Two views count as turned the same way if no number of their matrices
 * that turning changes differs by more than this. A pan's own matrices
 * differ by about a hundredth of it, from rounding.
 */
const SAME_TURN = 1e-4;

export interface StreamedFrame {
  /** What to draw now. */
  tiles: TerrainTile[];
  /** The addresses of those tiles, in the same order. */
  ids: TileId[];
  /** How many tiles are drawn at each level. Index 0 is the finest. */
  drawnByLevel: number[];
  /** Tiles this view still waits for: the ones it needs now and the ones asked for ahead. */
  waiting: number;
  /** Of those, the ones just off screen, asked for ahead. Nothing on screen waits for them. */
  ahead: number;
  /**
   * True while a tile on screen is still being eased in. The same view
   * draws a different picture a moment later, so the page has to draw
   * again without being asked. With nothing waiting and nothing easing the
   * picture is final.
   */
  easing: boolean;
  /**
   * True while a tile this view uses has edge normals left to measure
   * again, because a frame spends only so long on them. The picture
   * changes very slightly when they are done, so the page draws again
   * for this too.
   */
  mending: boolean;
  /**
   * Tiles the view holds that a small move of the camera would put on
   * screen (`soon` in select.ts). They keep their normals, or are given
   * them back.
   */
  soon: TileId[];
  /**
   * Horizon maps this view's shadows still wait for. 0 when shadows are
   * not cast. A tile whose map has not arrived is drawn with a coarser
   * map's shadows or with none, and the page draws again when it lands.
   */
  shadowsWaiting: number;
  memory: TileMemory;
}

/** What the loaded tiles cost, against what they may cost. */
export interface TileMemory {
  /** Tiles held now. */
  tiles: number;
  /** Their bytes, on the CPU and the GPU together, and the horizon maps' with them. */
  bytes: number;
  /** Of those bytes, the ones of tiles the latest view used and of the horizon maps its tiles read. */
  inUseBytes: number;
  /** Horizon maps held now, for cast shadows, and their bytes on the GPU, which are in `bytes`. */
  horizonMaps: number;
  horizonBytes: number;
  /** Of those maps, how many a tile of the latest view read. */
  horizonMapsInUse: number;
  /** Of the tiles held, how many have their textures on the GPU and can be drawn as they are. */
  textured: number;
  /** The most the tiles may take, in bytes. */
  budget: number;
  /** Of the tiles held, how many the latest view used. These are never dropped. */
  inUse: number;
  /** Tiles dropped to stay inside the budget, since the page opened. */
  dropped: number;
  /**
   * Times a tile's normals were worked out again on the page's thread,
   * since the page opened: the tile was on screen before a worker could
   * have them back. About 3 ms of the frame each time.
   */
  remade: number;
  /** Times a worker gave a tile its normals back before the tile was drawn, since the page opened. */
  remadeAhead: number;
  /** Tiles whose normals a worker is working out again now. */
  remaking: number;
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
  /** Resolves when no fetch is running or waiting, of tiles or of horizon maps. */
  idle(): Promise<void>;
  /** The tiles and horizon maps that failed to load, with the reason. They are not asked for again. */
  failures(): string[];
  /**
   * Casts shadows from the horizon files at `source` from the next frame
   * on (ADR 015), or stops with `undefined`. No file is asked for until
   * this is called: the maps are only for a page lit by the real sun.
   * After a stop the maps held are kept for a while, in case the light is
   * switched back, and count against the budget until they are freed.
   */
  castShadows(source: HorizonSource | undefined): void;
  /** Every horizon file asked for since the start, as "level/column/row", in order. */
  horizonsFetched(): string[];
  /**
   * Calls the `paint` option again with every tile that is loaded: for when
   * what a layer's pictures are made from arrives or changes after the tiles.
   */
  repaint(): void;
}

export interface StreamOptions {
  /** How one tile is fetched and decoded. The decode workers when left out. */
  load?: TileLoader;
  /**
   * How a tile that lost its normals has them worked out again before it
   * is back on screen. The decode workers when left out. False leaves it
   * to the frame that draws the tile, on the page's thread.
   */
  bake?: NormalBaker | false;
  /** Skirt depth in cells, in place of SKIRT_CELLS. */
  skirtCells?: number;
  /** False leaves the ground open where it ends, with no wall down to the floor. */
  walls?: boolean;
  /**
   * False tells no tile the ground past its corners (corners.ts), so the
   * walls at an inside corner of the built area cross, as they did before
   * tiles were told. For tests.
   */
  closeCorners?: boolean;
  /** The most the loaded tiles may take, in bytes. See budget.ts. */
  budget?: number;
  /** Frames off screen before a tile in use loses its heightmap texture, in place of IDLE_FRAMES. */
  idleFrames?: number;
  /** Frames off screen before it loses its normals too, in place of LONG_IDLE_FRAMES. */
  longIdleFrames?: number;
  /** Milliseconds a late tile takes to come down one level, in place of EASE_MS. 0 draws every tile as distance alone has it, at once. */
  easeMs?: number;
  /** The clock easing goes by, in milliseconds. The page's own when left out. */
  now?: () => number;
  /** How far beyond the screen's edge tiles are asked for, in place of AHEAD_MARGIN. 0 asks only for tiles on screen. */
  aheadMargin?: number;
  /**
   * False leaves the normals on a tile's edges as they were worked out
   * from the tile's own heights, one-sided. Left out, they are measured
   * again across the edge once the tile on the other side is loaded.
   */
  mendEdges?: boolean;
  /** Milliseconds of tile work in a frame after which no more edges are measured again, in place of MEND_MS_PER_FRAME. */
  mendMsPerFrame?: number;
  /**
   * How long a tile is taken to be on its way, in milliseconds, in place
   * of what the latest tiles took. Tiles are asked for where the camera
   * will be after that long (see `leadOf`). 0 asks only for where it is.
   */
  tileMs?: number;
  /**
   * Called with every tile when it is loaded, to give it what paints its
   * layers' pictures (`paint` of TerrainTile). Left out, tiles have none.
   */
  paint?: (tile: TerrainTile) => void;
  /** How one horizon file is fetched and decoded. The page's own fetch when left out. */
  loadSkylines?: SkylineLoader;
}

/** A loaded tile, and what the budget needs to know about it. */
interface Held {
  id: TileId;
  tile: TerrainTile;
  /** The number of the latest frame that used the tile. */
  lastUsed: number;
  /** The number of the latest frame that drew it, or of the frame it arrived in. */
  lastDrawn: number;
  /** The number of the latest frame that drew it or had it close to being drawn. */
  lastNear: number;
  /** The means to give up the normals a worker is working out again for it, while it is. */
  baking: AbortController | undefined;
  /**
   * How many levels coarser than its own samples the tile was drawn when
   * it last went on screen, and when that was. See ease.ts.
   */
  easeFrom: number;
  easeStart: number;
  /** True until the tile's textures are first made. */
  fresh: boolean;
  /** What has been freed of its textures since it was last drawn. */
  released: "nothing" | "heights" | "all";
  /**
   * For each corner of CORNERS (corners.ts), whether a wall of the tile
   * may end on ground past it: the tile has walls, and no tile beside it
   * on that corner's edge.
   */
  cornered: readonly boolean[];
  /** How many tiles had arrived when the ground past its corners was last looked for. */
  corneredAt: number;
  /** What the tile was then told of that ground, to tell it again only what has changed. */
  beyond: Float32Array | undefined;
  /** How many tiles had arrived when the tiles beside this one were last looked for. */
  mendedAt: number;
  /** Whether a loaded tile then had samples its edge normals have not been measured with. */
  toMend: boolean;
}

/** Where the tile across each edge is, in columns and rows: north, east, south, west. */
const ACROSS = [
  [0, -1],
  [1, 0],
  [0, 1],
  [-1, 0],
] as const;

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
    bake = bakeNormalsInWorker,
    skirtCells = SKIRT_CELLS,
    walls = true,
    closeCorners: closing = true,
    budget = LAPTOP_TILE_BUDGET,
    idleFrames = IDLE_FRAMES,
    longIdleFrames = LONG_IDLE_FRAMES,
    easeMs = EASE_MS,
    now = () => performance.now(),
    aheadMargin = AHEAD_MARGIN,
    mendEdges: mending = true,
    mendMsPerFrame = MEND_MS_PER_FRAME,
    tileMs,
    paint,
    loadSkylines,
  }: StreamOptions = {},
): StreamedTerrain {
  const { manifest } = pyramid;
  const colorRange = [manifest.minHeight, manifest.maxHeight] as const;
  const floor = manifest.minHeight - FLOOR_BELOW * (manifest.maxHeight - manifest.minHeight);
  const ready = new Map<string, Held>();
  let dropped = 0;
  let remade = 0;
  let remadeAhead = 0;
  let remaking = 0;
  /** The workers' way of working normals out again, until it fails once. */
  let bakeAhead = bake;
  /** Counts the tiles that have arrived. The tiles beside a tile are looked for again only after it has grown. */
  let arrived = 0;
  /** Milliseconds this frame has spent on its tiles: uploading them, and measuring edges again. */
  let tileWork = 0;
  /** Counts the views drawn. A tile used by the latest one carries this number. */
  let frameNumber = 0;
  /** The tiles the view before this one drew, by key. */
  let shownBefore = new Map<string, Held>();
  const topLevel = Math.max(...manifest.levels.map(({ level }) => level));
  const failed = new Map<string, string>();
  /** The tiles on their way, each with the means to give it up. */
  const fetching = new Map<string, AbortController>();
  /** What the latest view wants and has not been started, most important first. */
  let wanted: TileId[] = [];
  let idleWaiters: (() => void)[] = [];
  /** How long each of the latest tiles was on its way, in milliseconds. */
  const tileTimes: number[] = [];
  /** The latest views, oldest first: when, from where, and which way the camera was turned. */
  let views: { time: number; eye: SelectionView["eye"]; turned: number[] }[] = [];
  /** How far the nearest ground on screen was in the view before this one, in meters. */
  let nearestGround = Infinity;
  /** The share of its full length the camera's way is taken at. See LEAD_LESS_FROM. */
  let leadShare = 1;
  /** The horizon maps, once shadows have been cast, and where their files are while they are. */
  let maps: HorizonMaps | undefined;
  let mapsFrom: HorizonSource | undefined;
  let castFrom: HorizonSource | undefined;
  /** Whether tiles may still be reading a map, and have to be told when shadows stop. */
  let shaded = false;
  /** What the maps cost after the latest frame. */
  let horizons: HorizonUse = { maps: 0, bytes: 0, inUse: 0, inUseBytes: 0, waiting: 0 };

  /**
   * How far the camera will have moved by the time a tile asked for now
   * has arrived, if it keeps moving as it has over the latest views: its
   * speed times how long tiles are taking. Selection asks for the ground
   * on the way there. Nothing if the camera has turned, because where a
   * turning view will be is not its eye's move carried on.
   */
  const leadOf = (view: SelectionView, time: number): [number, number, number] => {
    // The rows of the matrix that place a point across and up the screen
    // and say how far away it is. They are the same for two views that
    // differ only in where the eye is.
    const m = view.viewProjection as ArrayLike<number>;
    const turned = [0, 1, 3, 4, 5, 7, 8, 9, 11].map((at) => m[at] as number);
    views = views.filter((past) => time - past.time <= SPEED_OVER_MS);
    const oldest = views[0];
    views.push({ time, eye: view.eye, turned });
    const delay = Math.min((tileMs ?? Math.max(0, ...tileTimes)) * LEAD_SLACK, MAX_LEAD_MS);
    if (!oldest || delay <= 0 || time <= oldest.time) return [0, 0, 0];
    const same = views.every((past) =>
      past.turned.every((value, at) => Math.abs(value - (turned[at] as number)) <= SAME_TURN),
    );
    if (!same) return [0, 0, 0];
    let share = (delay / (time - oldest.time)) * leadShare;
    const down = (oldest.eye[2] - view.eye[2]) * share;
    if (down > MAX_LEAD_DOWN * nearestGround) share *= (MAX_LEAD_DOWN * nearestGround) / down;
    return [
      (view.eye[0] - oldest.eye[0]) * share,
      (view.eye[1] - oldest.eye[1]) * share,
      (view.eye[2] - oldest.eye[2]) * share,
    ];
  };

  const settleIfIdle = () => {
    if (fetching.size > 0 || wanted.length > 0 || maps?.busy) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters = [];
  };

  /** Gives up the normals a worker is working out for a tile, if one is. */
  const stopBaking = (held: Held) => {
    if (!held.baking) return;
    held.baking.abort();
    held.baking = undefined;
    remaking--;
  };

  const release = (held: Held, what: "heights" | "all") => {
    if (what === "all") stopBaking(held);
    held.tile.release(what);
    held.released = what;
    // Normals that are worked out again start one-sided again.
    if (what === "all") held.mendedAt = -1;
  };

  /**
   * Has a worker work out the normals of a tile that lost them. They are
   * the tile's own again once they are back, and go to the GPU in the next
   * frame that uses the tile. If the tile is drawn first, that frame works
   * them out itself and these are dropped.
   */
  const startBaking = (held: Held, baker: NormalBaker) => {
    const controller = new AbortController();
    held.baking = controller;
    remaking++;
    baker(held.tile.heightmap, controller.signal)
      .then((normals) => {
        if (held.baking !== controller) return;
        held.baking = undefined;
        remaking--;
        held.tile.heightmap.normals = normals;
        remadeAhead++;
      })
      .catch((error: unknown) => {
        if (held.baking !== controller) return;
        held.baking = undefined;
        remaking--;
        // Without workers, normals are worked out in the frame that draws the tile, as before.
        console.warn("Normals could not be worked out off the page's thread.", error);
        bakeAhead = false;
      });
  };

  /**
   * The loaded heightmap that holds the ground of the tile `east` columns
   * and `south` rows from a tile: that tile itself, or else the finest
   * loaded tile above it. Every tile above a drawn tile is loaded, so
   * beside a drawn tile of another level there is always one to find.
   */
  const loadedAt = (
    id: TileId,
    [east, south]: readonly [number, number],
  ): Heightmap | undefined => {
    let column = id.column + east;
    let row = id.row + south;
    for (let level = id.level; level <= topLevel; level++, column >>= 1, row >>= 1) {
      const held = ready.get(tileKey({ level, column, row }));
      if (held) return held.tile.heightmap;
    }
    return undefined;
  };

  /** The loaded heightmap that holds the ground across one edge of a tile. */
  const acrossFrom = (id: TileId, edge: number): Heightmap | undefined =>
    loadedAt(id, ACROSS[edge] as (typeof ACROSS)[number]);

  /**
   * Tells a tile the ground past its corners (corners.ts), if a tile that
   * has arrived since it was last looked at may hold more of it. A handful
   * of samples, so it is not counted against the frame's time.
   */
  const closeCorners = (held: Held) => {
    if (held.corneredAt === arrived || !held.cornered.includes(true)) return;
    held.corneredAt = arrived;
    const beyond = groundBeyond(
      held.tile.heightmap,
      CORNERS.map(({ across }, corner) =>
        held.cornered[corner] ? loadedAt(held.id, across) : undefined,
      ),
    );
    // The tile is told only what is new. Object.is, because NaN is not equal to itself.
    const before = held.beyond;
    if (before && beyond.every((height, at) => Object.is(height, before[at]))) return;
    held.beyond = beyond;
    held.tile.closeCorners(beyond);
  };

  /**
   * Measures the normals on a tile's edges again, across those edges, if a
   * tile that has arrived since it was last looked at makes that possible
   * and the frame has time left for it. True if the tile is left with
   * edges still to measure.
   */
  const mendOne = (held: Held): boolean => {
    // A tile whose normals were freed has none to mend. It is looked at
    // again in the frame that draws it, once they are worked out again.
    if (held.released === "all") return false;
    if (held.mendedAt !== arrived) {
      held.mendedAt = arrived;
      const { heightmap, mendedFrom } = held.tile;
      // Nothing can be gained on an edge measured with a tile of the same level.
      held.toMend = EDGES.some((edge) => {
        const from = mendedFrom[edge] as number;
        return from > 0 && finestMendable(heightmap, acrossFrom(held.id, edge)) < from;
      });
    }
    if (!held.toMend) return false;
    if (tileWork > mendMsPerFrame) return true;
    const start = performance.now();
    held.tile.mendEdges(EDGES.map((edge) => acrossFrom(held.id, edge)));
    tileWork += performance.now() - start;
    held.toMend = false;
    return false;
  };

  /**
   * Measures edge normals again for the tiles the latest view uses, the
   * ones it draws first. Run once the view's tiles have their textures.
   * True if work is left for the next frame.
   */
  const mend = (drawn: readonly TileId[]): boolean => {
    if (!mending) return false;
    let left = false;
    for (const id of drawn) left = mendOne(ready.get(tileKey(id)) as Held) || left;
    for (const held of ready.values()) {
      if (held.lastUsed === frameNumber) left = mendOne(held) || left;
    }
    return left;
  };

  /**
   * Run once a view, after the tiles it draws have their textures.
   *
   * First, a tile the view uses and has not drawn for a while loses its
   * heightmap texture, and after a long while in which it was not even
   * close to being drawn, its normals. Its heights stay.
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
        const away = frameNumber - held.lastNear;
        if (away > longIdleFrames && held.released !== "all") release(held, "all");
        else if (offScreen > idleFrames && held.released === "nothing") release(held, "heights");
      }
      total += bytesOf(held);
    }
    total += horizons.bytes;
    if (total <= budget) return;
    // A horizon map nothing on screen reads goes before any tile does: it
    // is a seventh of a tile, and the browser has its file.
    if (maps) {
      total -= horizons.bytes;
      horizons = maps.trim(total + horizons.bytes - budget);
      total += horizons.bytes;
      if (total <= budget) return;
    }
    const idle = [...ready.entries()]
      .filter(([, held]) => held.lastUsed < frameNumber)
      .sort(([, a], [, b]) => a.lastUsed - b.lastUsed || a.id.level - b.id.level);
    for (const [key, held] of idle) {
      if (total <= budget) return;
      total -= bytesOf(held);
      stopBaking(held);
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

  /**
   * Gives the tiles a frame draws their horizon maps, before they are
   * uploaded, and has the maps that are missing fetched. With shadows off
   * the tiles are told once that they have none, and the maps held are
   * left to age out.
   */
  const shade = (draw: readonly TileId[]) => {
    if (castFrom && castFrom !== mapsFrom) {
      maps?.clear();
      mapsFrom = castFrom;
      maps = createHorizonMaps(
        renderer,
        castFrom,
        () => {
          onChange();
          settleIfIdle();
        },
        { load: loadSkylines },
      );
    }
    if (!maps) return;
    if (castFrom) {
      horizons = maps.use(draw.map((id) => ({ id, tile: (ready.get(tileKey(id)) as Held).tile })));
      shaded = true;
    } else {
      if (shaded) for (const { tile } of ready.values()) tile.shadeFrom(undefined);
      shaded = false;
      horizons = maps.use([]);
    }
  };

  /** How many levels coarser than its own samples a tile is drawn at a time. */
  const coarsenessOf = (held: Held, time: number) =>
    coarsenessAfter(held.easeFrom, time - held.easeStart, easeMs);

  /**
   * What a tile that was not on screen a frame ago starts at, so that it
   * draws the ground as the frame before drew it.
   *
   * In place of a coarser tile it starts in that tile's shape: one level
   * up for its parent, two for the tile above that. If the coarser tile
   * was still being eased in itself, what it had left is added, so a
   * string of late levels is one steady sharpening and not a jump for
   * each. In place of finer tiles it takes what they had left beyond its
   * own level, which is nothing unless they had just arrived. Ground that
   * was not on screen has nothing to keep to, and starts as it is.
   */
  const startingCoarseness = (id: TileId, time: number): number => {
    let above = id;
    for (let up = 1; above.level < topLevel; up++) {
      above = { level: above.level + 1, column: above.column >> 1, row: above.row >> 1 };
      const coarser = shownBefore.get(tileKey(above));
      if (coarser) return coarsenessOf(coarser, time) + up;
    }
    let left = 0;
    for (const finer of shownBefore.values()) {
      const down = id.level - finer.id.level;
      if (down <= 0) continue;
      if (finer.id.column >> down !== id.column || finer.id.row >> down !== id.row) continue;
      left = Math.max(left, coarsenessOf(finer, time) - down);
    }
    return left;
  };

  const start = (id: TileId) => {
    const key = tileKey(id);
    const controller = new AbortController();
    fetching.set(key, controller);
    const asked = now();
    load(pyramid, id, controller.signal)
      .then((heightmap) => {
        // A tile given up is not kept, even if it arrived all the same.
        if (controller.signal.aborted) return;
        tileTimes.push(now() - asked);
        if (tileTimes.length > TILE_TIMES_KEPT) tileTimes.shift();
        const skirt = skirtCells * heightmap.spacing;
        const { level, column, row } = id;
        // North, east, south, west: whether the pyramid has no tile there.
        const open = [
          { level, column, row: row - 1 },
          { level, column: column + 1, row },
          { level, column, row: row + 1 },
          { level, column: column - 1, row },
        ].map((beside) => !pyramid.has(beside));
        const tile = renderer.createTile(heightmap, {
          colorRange,
          skirt,
          walls: walls ? { floor, open } : undefined,
        });
        paint?.(tile);
        // The latest view asked for it, so it counts as used by that view.
        // Its textures are made in the next frame that asks about it.
        arrived++;
        ready.set(key, {
          id,
          tile,
          lastUsed: frameNumber,
          lastDrawn: frameNumber,
          lastNear: frameNumber,
          baking: undefined,
          easeFrom: 0,
          easeStart: 0,
          fresh: true,
          released: "nothing",
          cornered: CORNERS.map(({ edge }) => walls && closing && open[edge] === true),
          corneredAt: -1,
          beyond: undefined,
          mendedAt: -1,
          toMend: false,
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
      const time = now();
      const lead = leadOf(view, time);
      // Selection asks only about tiles this view needs: the ones it draws,
      // the coarser ones it walks through to reach them, the children of a
      // tile it is about to replace, and the same just beyond the screen's
      // edge. Each question is taken as a use.
      const selection = selectTiles(
        pyramid,
        view,
        (id) => {
          const held = ready.get(tileKey(id));
          if (!held) return undefined;
          held.lastUsed = frameNumber;
          return [held.tile.heightmap.minHeight, held.tile.heightmap.maxHeight];
        },
        aheadMargin,
        lead,
      );
      nearestGround = selection.nearest;
      // What is drawn has its textures before memory is counted. A tile
      // that came back on screen gets again what it had lost.
      const uploadsStart = performance.now();
      const shown = new Map<string, Held>();
      let easing = false;
      shade(selection.draw);
      for (const id of selection.draw) {
        const key = tileKey(id);
        const held = ready.get(key) as Held;
        held.lastDrawn = held.lastNear = frameNumber;
        // On screen before a worker had its normals back: `upload` works them out here.
        if (held.released === "all" && !held.tile.heightmap.normals) remade++;
        stopBaking(held);
        held.released = "nothing";
        held.fresh = false;
        closeCorners(held);
        held.tile.upload();
        if (easeMs > 0) {
          // A tile new on screen starts where the frame before left the
          // ground. One that was there goes on coming down.
          if (!shownBefore.has(key)) {
            held.easeFrom = startingCoarseness(id, time);
            held.easeStart = time;
          }
          const coarseness = coarsenessOf(held, time);
          held.tile.ease(coarseness);
          easing ||= coarseness > 0;
        }
        shown.set(key, held);
      }
      shownBefore = shown;
      // A tile that has arrived and that this view still asks about is
      // uploaded now, though it may wait a frame or two for the rest of its
      // four. Otherwise all four would be uploaded in the frame they go on
      // screen, and that frame would be late. A tile the view has stopped
      // asking about is not uploaded at all.
      // The same goes for normals a worker has worked out again: they go
      // to the GPU now, so that the frame that draws the tile has only its
      // heights to upload, and so that its edges are mended by then.
      for (const held of ready.values()) {
        if (held.lastUsed !== frameNumber) continue;
        if (held.fresh) {
          held.fresh = false;
          held.tile.upload();
        } else if (held.released === "all" && held.tile.heightmap.normals) {
          held.tile.upload("normals");
          held.released = "heights";
        }
      }
      for (const id of selection.soon) (ready.get(tileKey(id)) as Held).lastNear = frameNumber;
      // Then edges are measured again, with what is left of the frame's time for tiles.
      tileWork = performance.now() - uploadsStart;
      const mendingLeft = mend(selection.draw);
      trim();
      // A tile that may be drawn soon and has lost its normals gets them
      // back from a worker, if the view's own tiles leave room for them in
      // the budget: tiles the view has left make way, but past what the
      // view itself may hold the normals would be freed again at once.
      if (bakeAhead) {
        const lacking = selection.soon
          .map((id) => ready.get(tileKey(id)) as Held)
          .filter(
            (held) => held.released === "all" && !held.baking && !held.tile.heightmap.normals,
          );
        if (lacking.length > 0) {
          const bytes = normalBytes(manifest.tileSamples);
          let inUse = remaking * bytes;
          for (const held of ready.values()) {
            if (held.lastUsed === frameNumber) inUse += bytesOf(held);
          }
          for (const held of lacking) {
            inUse += bytes;
            if (inUse > budget) break;
            startBaking(held, bakeAhead);
          }
        }
      }
      // Each view replaces the waiting list, so tiles the camera has moved
      // away from are not fetched. One already on its way is given up, which
      // frees its place for a tile this view does want.
      // Tiles asked for ahead come after the ones the view needs now.
      const unfailed = (id: TileId) => !failed.has(tileKey(id));
      const aheadOf = selection.ahead.filter(unfailed);
      const lacking = [...selection.fetch.filter(unfailed), ...aheadOf];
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
      bytes += horizons.bytes;
      inUseBytes += horizons.inUseBytes;
      if (inUseBytes > LEAD_LESS_FROM * budget) leadShare = Math.max(0, leadShare - LEAD_LESS_STEP);
      else if (inUseBytes < LEAD_MORE_BELOW * budget) {
        leadShare = Math.min(1, leadShare + LEAD_MORE_STEP);
      }
      return {
        tiles: selection.draw.map((id) => (ready.get(tileKey(id)) as Held).tile),
        ids: selection.draw,
        drawnByLevel: Array.from(drawnByLevel, (count) => count ?? 0),
        waiting: lacking.length,
        ahead: aheadOf.length,
        easing,
        mending: mendingLeft,
        soon: selection.soon,
        shadowsWaiting: horizons.waiting,
        memory: {
          tiles: ready.size,
          bytes,
          inUseBytes,
          horizonMaps: horizons.maps,
          horizonBytes: horizons.bytes,
          horizonMapsInUse: horizons.inUse,
          textured,
          budget,
          inUse,
          dropped,
          remade,
          remadeAhead,
          remaking,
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
    failures: () => [
      ...[...failed].map(([key, reason]) => `${key}: ${reason}`),
      ...(maps?.failures() ?? []).map((failure) => `horizon map ${failure}`),
    ],
    castShadows(source) {
      castFrom = source;
    },
    horizonsFetched: () => [...(maps?.fetched ?? [])],
    repaint() {
      if (!paint) return;
      for (const { tile } of ready.values()) paint(tile);
      onChange();
    },
  };
}
