// Keeps the horizon maps a view's shadows are read from (ADR 015): asks
// for the map of each tile on screen, tells each tile which map to read
// and which part of it, and frees the maps no view has read for a while.
//
// Horizon files exist for tiles of 4 m samples and coarser. A finer tile
// reads the part of the 4 m tile's map that lies over it, so up to sixteen
// tiles of 1 m samples share one map. Until a tile's map has arrived it
// reads the map of the nearest coarser tile that is here, which holds
// every second place of the same skylines, and no map at all if none is.

import { fetchSkylines, type SkylineLoader } from "./fhz1";
import { tileKey, type TileId } from "./pyramid";
import type { HorizonMap, HorizonPart, TerrainRenderer, TerrainTile } from "./renderer";

/** Horizon files fetched at once, beside the terrain tiles on their way. */
export const MAX_HORIZON_FETCHES = 4;
/**
 * A map no drawn tile has read for this many frames is freed. It is 0.4 MB
 * and comes back from the browser's own cache, so it is not kept as long
 * as a tile's heights are. Ten seconds of frames.
 */
export const HORIZON_IDLE_FRAMES = 600;

/** Where the horizon files of a terrain are. */
export interface HorizonSource {
  /** The finest level whose tiles have a file: 2, the tiles of 4 m samples. */
  firstLevel: number;
  /** The coarsest level. */
  topLevel: number;
  /** Whether a tile has a file. */
  has(id: TileId): boolean;
  url(id: TileId): string;
}

/** What the maps cost and how far along they are, after a frame. */
export interface HorizonUse {
  /** Maps held now. */
  maps: number;
  /** Their bytes on the GPU. */
  bytes: number;
  /** Of those maps, the ones a tile of this frame reads, and their bytes. */
  inUse: number;
  inUseBytes: number;
  /** Maps this frame's tiles still wait for. */
  waiting: number;
}

export interface HorizonMaps {
  /**
   * Run once a frame with the tiles it draws, before they are uploaded:
   * gives each its map, starts fetching the maps that are missing, gives
   * up the ones no longer wanted and frees the ones left unread too long.
   * With no tiles, nothing is wanted and the maps held age out.
   */
  use(drawn: readonly { id: TileId; tile: TerrainTile }[]): HorizonUse;
  /**
   * Frees maps that this frame's tiles do not read, the one read longest
   * ago first, until `bytes` are freed or none is left. Returns what is
   * held afterwards.
   */
  trim(bytes: number): HorizonUse;
  /** True while a file is on its way. */
  readonly busy: boolean;
  /** The files that failed to load, with the reason. They are not asked for again. */
  failures(): string[];
  /** Every file asked for since the start, as "level/column/row", in order. */
  readonly fetched: readonly string[];
  /** Frees every map and gives up every fetch. Tiles must be given other maps before they are drawn. */
  clear(): void;
}

/** The tile whose horizon file a tile's shadows are read from. */
export function mapTileOf(id: TileId, firstLevel: number): TileId {
  const up = Math.max(0, firstLevel - id.level);
  return { level: id.level + up, column: id.column >> up, row: id.row >> up };
}

/** The part of the map of `map` that lies over the tile `id`, which is that tile or one under it. */
export function partOf(id: TileId, map: TileId): HorizonPart {
  const up = map.level - id.level;
  const share = 1 / 2 ** up;
  return [(id.column - map.column * 2 ** up) * share, (id.row - map.row * 2 ** up) * share, share];
}

interface Held {
  id: TileId;
  map: HorizonMap;
  /** The number of the latest frame in which a tile read it. */
  lastUsed: number;
}

/** `onChange` is called whenever a map arrives or fails, so the page can draw again. */
export function createHorizonMaps(
  renderer: Pick<TerrainRenderer, "createHorizonMap">,
  source: HorizonSource,
  onChange: () => void,
  {
    load = fetchSkylines,
    idleFrames = HORIZON_IDLE_FRAMES,
  }: { load?: SkylineLoader; idleFrames?: number } = {},
): HorizonMaps {
  const held = new Map<string, Held>();
  const failed = new Map<string, string>();
  const fetching = new Map<string, AbortController>();
  const fetched: string[] = [];
  let wanted: TileId[] = [];
  let frameNumber = 0;
  let latest: HorizonUse = { maps: 0, bytes: 0, inUse: 0, inUseBytes: 0, waiting: 0 };

  const start = (id: TileId) => {
    const key = tileKey(id);
    const controller = new AbortController();
    fetching.set(key, controller);
    fetched.push(key);
    load(source.url(id), controller.signal)
      .then((skylines) => {
        if (controller.signal.aborted) return;
        held.set(key, { id, map: renderer.createHorizonMap(skylines), lastUsed: frameNumber });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        // The ground there is drawn with a coarser map's shadows, or none.
        console.warn(`Could not load horizon map ${key}.`, error);
        failed.set(key, String(error));
      })
      .finally(() => {
        if (controller.signal.aborted) return;
        fetching.delete(key);
        pump();
        onChange();
      });
  };

  const pump = () => {
    while (fetching.size < MAX_HORIZON_FETCHES && wanted.length > 0) {
      const id = wanted.shift() as TileId;
      if (!fetching.has(tileKey(id))) start(id);
    }
  };

  const free = (key: string) => {
    held.get(key)?.map.destroy();
    held.delete(key);
  };

  return {
    use(drawn) {
      frameNumber++;
      const lacking = new Map<string, TileId>();
      for (const { id, tile } of drawn) {
        const own = mapTileOf(id, source.firstLevel);
        if (!source.has(own)) {
          tile.shadeFrom(undefined);
          continue;
        }
        const ownKey = tileKey(own);
        if (!held.has(ownKey) && !failed.has(ownKey)) lacking.set(ownKey, own);
        // The tile's own map, or the finest one above it that is here.
        let read: Held | undefined;
        for (let above = own; above.level <= source.topLevel;) {
          read = held.get(tileKey(above));
          if (read) break;
          above = { level: above.level + 1, column: above.column >> 1, row: above.row >> 1 };
        }
        if (read) read.lastUsed = frameNumber;
        tile.shadeFrom(read?.map, read && partOf(id, read.id));
      }
      // Each frame replaces the waiting list, as the stream's does for tiles.
      for (const [key, controller] of fetching) {
        if (lacking.has(key)) continue;
        fetching.delete(key);
        controller.abort();
      }
      wanted = [...lacking.values()].filter((id) => !fetching.has(tileKey(id)));
      pump();

      let bytes = 0;
      let inUse = 0;
      let inUseBytes = 0;
      for (const [key, { map, lastUsed }] of held) {
        if (frameNumber - lastUsed > idleFrames) {
          free(key);
          continue;
        }
        bytes += map.bytes;
        if (lastUsed !== frameNumber) continue;
        inUse++;
        inUseBytes += map.bytes;
      }
      latest = { maps: held.size, bytes, inUse, inUseBytes, waiting: lacking.size };
      return latest;
    },
    trim(bytes) {
      let freed = 0;
      const idle = [...held.entries()]
        .filter(([, { lastUsed }]) => lastUsed < frameNumber)
        .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
      for (const [key, { map }] of idle) {
        if (freed >= bytes) break;
        freed += map.bytes;
        free(key);
      }
      latest = { ...latest, maps: held.size, bytes: latest.bytes - freed };
      return latest;
    },
    get busy() {
      return fetching.size > 0 || wanted.length > 0;
    },
    failures: () => [...failed].map(([key, reason]) => `${key}: ${reason}`),
    fetched,
    clear() {
      for (const controller of fetching.values()) controller.abort();
      fetching.clear();
      wanted = [];
      for (const key of [...held.keys()]) free(key);
    },
  };
}

/** The parts of a horizon bake's manifest.json that the client reads. */
export interface HorizonManifest {
  format: string;
  version: string;
  /** The terrain the skylines were walked over. */
  terrain: { version: string; tilesSha256: string };
  /** The finest level whose tiles have a file. */
  firstLevel: number;
  /** A tile's file under the manifest's folder, with {level}, {column} and {row} to fill in. */
  tilePath: string;
  encoding: string;
}

const FORMAT = "facet-horizons/1";
const ENCODING = "FHZ1";

/**
 * Where a bake's files are, from its manifest and the terrain they are
 * asked for. `baseUrl` ends with a slash. Throws if the bake was walked
 * over another terrain: its shadows would be some other ground's.
 */
export function horizonSourceOf(
  manifest: HorizonManifest,
  baseUrl: string,
  terrain: {
    manifest: { version?: string; tilesSha256?: string; levels: { level: number }[] };
    has(id: TileId): boolean;
  },
): HorizonSource {
  if (manifest.format !== FORMAT || manifest.encoding !== ENCODING) {
    throw new Error(`Unknown horizon format: ${manifest.format}, ${manifest.encoding}`);
  }
  const { version, tilesSha256 } = terrain.manifest;
  if (manifest.terrain.tilesSha256 !== tilesSha256) {
    throw new Error(
      `Horizons ${manifest.version} are of terrain ${manifest.terrain.version}, not of ${version ?? "the terrain on the page"}`,
    );
  }
  const { firstLevel } = manifest;
  return {
    firstLevel,
    topLevel: Math.max(...terrain.manifest.levels.map(({ level }) => level)),
    // The terrain's manifest lists the tiles. Each from the first level up has a file.
    has: (id) => id.level >= firstLevel && terrain.has(id),
    url: ({ level, column, row }) =>
      baseUrl +
      manifest.tilePath
        .replace("{level}", String(level))
        .replace("{column}", String(column))
        .replace("{row}", String(row)),
  };
}

/** Fetches the manifest of the bake in the folder at `baseUrl` (which ends with a slash). */
export async function loadHorizonSource(
  baseUrl: string,
  terrain: Parameters<typeof horizonSourceOf>[2],
): Promise<HorizonSource> {
  const response = await fetch(`${baseUrl}manifest.json`);
  if (!response.ok) throw new Error(`${baseUrl}manifest.json answered ${response.status}`);
  return horizonSourceOf((await response.json()) as HorizonManifest, baseUrl, terrain);
}
