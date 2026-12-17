// Runs in a Web Worker. Fetches a tile, removes its compression and decodes
// it, all off the page's thread, and hands the heights back without a copy.
// decode-pool.ts is the page's side of this.

import { fetchTile } from "./fht1";

/** What the page asks of the worker. `job` names the request in the answer. */
export type DecodeRequest =
  { type: "load"; job: number; url: string } | { type: "cancel"; job: number };

/** The worker's answer to one "load". */
export type DecodeReply =
  | {
      job: number;
      ok: true;
      size: number;
      step: number;
      /** The heights' buffer, moved to the page and not copied. */
      heights: ArrayBuffer;
      minHeight: number;
      maxHeight: number;
      missing: number;
    }
  | { job: number; ok: false; error: string };

/** The downloads under way, by job, so that one can be stopped. */
const running = new Map<number, AbortController>();

async function load(job: number, url: string): Promise<void> {
  const controller = new AbortController();
  running.set(job, controller);
  let reply: DecodeReply;
  try {
    const tile = await fetchTile(url, controller.signal);
    const heights = tile.heights.buffer as ArrayBuffer;
    reply = {
      job,
      ok: true,
      size: tile.size,
      step: tile.step,
      heights,
      minHeight: tile.minHeight,
      maxHeight: tile.maxHeight,
      missing: tile.missing,
    };
  } catch (error) {
    reply = { job, ok: false, error: String(error) };
  }
  running.delete(job);
  // The page has stopped listening for a job it cancelled.
  if (controller.signal.aborted) return;
  postMessage(reply, { transfer: reply.ok ? [reply.heights] : [] });
}

addEventListener("message", ({ data }: MessageEvent<DecodeRequest>) => {
  if (data.type === "load") void load(data.job, data.url);
  else running.get(data.job)?.abort();
});
