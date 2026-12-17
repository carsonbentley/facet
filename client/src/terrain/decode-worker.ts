// Runs in a Web Worker. Fetches a tile, removes its compression and decodes
// it and works out its normals, all off the page's thread, and hands the
// 16-bit heights and the normals back without a copy. It also works out
// again the normals of a tile the page still has the heights of.
// decode-pool.ts is the page's side of this.

import { fetchTile } from "./fht1";
import { heightsInMeters } from "./heightmap";
import { bakeNormals } from "./normals";

/** What the page asks of the worker. `job` names the request in the answer. */
export type DecodeRequest =
  | {
      type: "load";
      job: number;
      url: string;
      /** Meters between the tile's samples. The normals depend on it. */
      spacing: number;
    }
  | {
      /** Works out the normals of a tile from its heights, for a tile whose normals the page has freed. */
      type: "bake";
      job: number;
      size: number;
      base: number;
      step: number;
      spacing: number;
      /** The buffer of a copy of the tile's 16-bit stored heights. The page keeps its own. */
      stored: ArrayBuffer;
    }
  | { type: "cancel"; job: number };

/** The worker's answer to one "load", one "bake", or either that failed. */
export type DecodeReply =
  | {
      type: "loaded";
      job: number;
      ok: true;
      size: number;
      base: number;
      step: number;
      /** The buffer of the 16-bit stored heights, moved to the page and not copied. */
      stored: ArrayBuffer;
      minHeight: number;
      maxHeight: number;
      missing: number;
      /** The tile's normal texture, moved the same way. */
      normals: ArrayBuffer;
    }
  | {
      type: "baked";
      job: number;
      ok: true;
      /** The tile's normal texture, moved to the page and not copied. */
      normals: ArrayBuffer;
    }
  | { job: number; ok: false; error: string };

/** The downloads under way, by job, so that one can be stopped. */
const running = new Map<number, AbortController>();

async function load(job: number, url: string, spacing: number): Promise<void> {
  const controller = new AbortController();
  running.set(job, controller);
  let reply: DecodeReply;
  try {
    const tile = await fetchTile(url, controller.signal);
    reply = {
      type: "loaded",
      job,
      ok: true,
      size: tile.size,
      base: tile.base,
      step: tile.step,
      stored: tile.stored.buffer as ArrayBuffer,
      minHeight: tile.minHeight,
      maxHeight: tile.maxHeight,
      missing: tile.missing,
      // The heights in meters live only as long as this call.
      normals: bakeNormals(heightsInMeters(tile), tile.size, spacing).buffer as ArrayBuffer,
    };
  } catch (error) {
    reply = { job, ok: false, error: String(error) };
  }
  running.delete(job);
  // The page has stopped listening for a job it cancelled.
  if (controller.signal.aborted) return;
  postMessage(reply, {
    transfer: reply.ok && reply.type === "loaded" ? [reply.stored, reply.normals] : [],
  });
}

/**
 * Works a tile's normals out from a copy of its heights. This runs in one
 * go, so a "cancel" for it is read only afterwards and finds nothing to
 * stop: the page drops the answer.
 */
function bake(request: Extract<DecodeRequest, { type: "bake" }>): void {
  const { job, size, spacing } = request;
  let reply: DecodeReply;
  try {
    const heights = heightsInMeters({ ...request, stored: new Uint16Array(request.stored) });
    const normals = bakeNormals(heights, size, spacing).buffer as ArrayBuffer;
    reply = { type: "baked", job, ok: true, normals };
  } catch (error) {
    reply = { job, ok: false, error: String(error) };
  }
  postMessage(reply, { transfer: reply.ok && reply.type === "baked" ? [reply.normals] : [] });
}

addEventListener("message", ({ data }: MessageEvent<DecodeRequest>) => {
  if (data.type === "load") void load(data.job, data.url, data.spacing);
  else if (data.type === "bake") bake(data);
  else running.get(data.job)?.abort();
});
