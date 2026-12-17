// The page's side of tile decoding: a small pool of workers that fetch and
// decode tiles off the page's thread (decode-worker.ts). If the workers
// cannot be started, tiles are loaded on the page instead, as before.

import type { DecodeReply, DecodeRequest } from "./decode-worker";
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

interface Job {
  finish(reply: DecodeReply): void;
  /** Loads the tile on the page instead, because the worker is gone. */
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
 * A tile loader that does its work in `count` workers made by `start`. A
 * tile goes to the worker with the fewest under way.
 *
 * If a worker fails (its script did not load, or it threw outside a job),
 * the pool is given up: the tiles that worker had are loaded on the page,
 * and so is every tile asked for afterwards.
 */
export function createDecodePool(
  count = DECODE_WORKERS,
  start: () => Worker = startWorker,
): TileLoader {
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

  return (pyramid, id, signal) => {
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
          try {
            const heightmap = placeTile(pyramid, id, {
              ...reply,
              heights: new Float32Array(reply.heights),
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
}

let shared: TileLoader | undefined;

/** The page's one pool, started when the first tile is asked for. */
export const loadTileInWorker: TileLoader = (pyramid, id, signal) => {
  shared ??= createDecodePool();
  return shared(pyramid, id, signal);
};
