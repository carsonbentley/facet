// The page's side of tile decoding: a small pool of workers that fetch and
// decode tiles off the page's thread (decode-worker.ts), and work out again
// the normals of a tile that had them freed. If the workers cannot be
// started, tiles are loaded on the page instead, as before.

import type { DecodeReply, DecodeRequest } from "./decode-worker";
import type { Heightmap } from "./heightmap";
import { loadPyramidTile, placeTile, type TileLoader } from "./pyramid";

/**
 * Workers in the pool. One tile is a few milliseconds of work and at most
 * six are on their way at once, so one worker would keep up. The second is
 * there so a tile that lands while another is being decoded does not wait.
 */
export const DECODE_WORKERS = 2;

/** Starts one decode worker. Vite bundles the worker's file from this line. */
function startWorker(): Worker {
  return new Worker(new URL("./decode-worker.ts", import.meta.url), {
    type: "module",
    name: "tile decoder",
  });
}

/**
 * Works out a tile's normal texture from its heights, off the page's
 * thread. The heightmap is left as it is. Rejects if that cannot be done
 * off the page's thread: whoever asked then does it on the page, when the
 * tile is drawn and not before.
 */
export type NormalBaker = (heightmap: Heightmap, signal?: AbortSignal) => Promise<Int8Array>;

export interface DecodePool {
  load: TileLoader;
  bake: NormalBaker;
}

interface Job {
  finish(reply: DecodeReply): void;
  /** Does the work on the page instead, or gives it up, because the worker is gone. */
  moveToPage(): void;
}

interface Member {
  worker: Worker;
  jobs: Map<number, Job>;
}

function aborted(): DOMException {
  return new DOMException("The tile is no longer wanted", "AbortError");
}

/**
 * A tile loader and a normal baker that do their work in `count` workers
 * made by `start`. A job goes to the worker with the fewest under way.
 *
 * If a worker fails (its script did not load, or it threw outside a job),
 * the pool is given up: the tiles that worker had are loaded on the page,
 * and so is every tile asked for afterwards. Normals asked for are
 * refused from then on.
 */
export function createDecodePool(
  count = DECODE_WORKERS,
  start: () => Worker = startWorker,
): DecodePool {
  const members: Member[] = [];
  let broken = typeof Worker === "undefined";
  let nextJob = 0;

  const giveUp = (member: Member, event: ErrorEvent) => {
    console.warn(
      "A tile decode worker failed. Tiles are decoded on the page from here on.",
      event.message,
    );
    broken = true;
    const jobs = [...member.jobs.values()];
    member.jobs.clear();
    for (const job of jobs) job.moveToPage();
    // The other workers finish what they have and are then left idle.
  };

  const add = (): Member => {
    const member: Member = { worker: start(), jobs: new Map() };
    member.worker.addEventListener("message", ({ data }: MessageEvent<DecodeReply>) => {
      const job = member.jobs.get(data.job);
      member.jobs.delete(data.job);
      job?.finish(data);
    });
    member.worker.addEventListener("error", (event) => giveUp(member, event));
    members.push(member);
    return member;
  };

  /** An idle worker, a new one while the pool is not full, or the least busy. */
  const pick = (): Member => {
    const least = members.reduce<Member | undefined>(
      (a, b) => (a && a.jobs.size <= b.jobs.size ? a : b),
      undefined,
    );
    if (least && (least.jobs.size === 0 || members.length >= count)) return least;
    return add();
  };

  const load: TileLoader = (pyramid, id, signal) => {
    if (signal?.aborted) return Promise.reject(aborted());
    if (broken) return loadPyramidTile(pyramid, id, signal);
    let member: Member;
    try {
      member = pick();
    } catch (error) {
      console.warn(
        "Tile decode workers could not be started. Tiles are decoded on the page.",
        error,
      );
      broken = true;
      return loadPyramidTile(pyramid, id, signal);
    }
    const job = nextJob++;
    const send = (request: DecodeRequest) => member.worker.postMessage(request);

    return new Promise((resolve, reject) => {
      const cancel = () => {
        // The worker stops the download. Its answer, if one is already on
        // its way, finds no job and is dropped.
        if (member.jobs.delete(job)) send({ type: "cancel", job });
        reject(aborted());
      };
      signal?.addEventListener("abort", cancel, { once: true });
      member.jobs.set(job, {
        finish(reply) {
          signal?.removeEventListener("abort", cancel);
          if (!reply.ok) return reject(new Error(reply.error));
          if (reply.type !== "loaded") return reject(new Error("Not a tile"));
          try {
            const heightmap = placeTile(pyramid, id, {
              ...reply,
              stored: new Uint16Array(reply.stored),
            });
            resolve({ ...heightmap, normals: new Int8Array(reply.normals) });
          } catch (error) {
            reject(error);
          }
        },
        moveToPage() {
          signal?.removeEventListener("abort", cancel);
          loadPyramidTile(pyramid, id, signal).then(resolve, reject);
        },
      });
      send({
        type: "load",
        job,
        url: new URL(pyramid.url(id), location.href).href,
        spacing: pyramid.footprint(id).spacing,
      });
    });
  };

  const noWorkers = () => new Error("The tile decode workers are not running");

  const bake: NormalBaker = ({ size, base, step, spacing, stored }, signal) => {
    if (signal?.aborted) return Promise.reject(aborted());
    if (broken) return Promise.reject(noWorkers());
    let member: Member;
    try {
      member = pick();
    } catch {
      broken = true;
      return Promise.reject(noWorkers());
    }
    const job = nextJob++;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        // The worker's answer finds no job and is dropped.
        member.jobs.delete(job);
        reject(aborted());
      };
      signal?.addEventListener("abort", cancel, { once: true });
      member.jobs.set(job, {
        finish(reply) {
          signal?.removeEventListener("abort", cancel);
          if (!reply.ok) return reject(new Error(reply.error));
          if (reply.type !== "baked") return reject(new Error("Not a tile's normals"));
          resolve(new Int8Array(reply.normals));
        },
        moveToPage() {
          signal?.removeEventListener("abort", cancel);
          reject(noWorkers());
        },
      });
      // The page goes on using its heights, so the worker is sent a copy:
      // half a megabyte, copied in well under a tenth of a millisecond.
      const copy = stored.slice().buffer as ArrayBuffer;
      const request: DecodeRequest = { type: "bake", job, size, base, step, spacing, stored: copy };
      member.worker.postMessage(request, [copy]);
    });
  };

  return { load, bake };
}

let shared: DecodePool | undefined;

/** The page's one pool, started when the first tile is asked for. */
export const loadTileInWorker: TileLoader = (pyramid, id, signal) => {
  shared ??= createDecodePool();
  return shared.load(pyramid, id, signal);
};

/** Works a tile's normals out again in the page's one pool. */
export const bakeNormalsInWorker: NormalBaker = (heightmap, signal) => {
  shared ??= createDecodePool();
  return shared.bake(heightmap, signal);
};
