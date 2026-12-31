// Tests for the tile Worker. Run with: npm test (in worker/)
//
// The bucket and the cache are stand-ins that count what they are asked.

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import worker from "../src/index.js";

const HOST = "https://facet-tiles.example.workers.dev";
const TILE = "terrain/wasatch-1/0/1/2.bin";

let bucket;
let cache;
let pending;

function makeBucket(objects) {
  return {
    reads: [],
    async get(key) {
      this.reads.push(key);
      const object = objects[key];
      if (object === undefined) return null;
      return {
        body: object.body,
        httpEtag: '"abc123"',
        writeHttpMetadata(headers) {
          for (const [name, value] of Object.entries(object.headers ?? {}))
            headers.set(name, value);
        },
      };
    },
    put() {
      throw new Error("The Worker must never write.");
    },
    delete() {
      throw new Error("The Worker must never delete.");
    },
  };
}

beforeEach(() => {
  bucket = makeBucket({
    [TILE]: {
      body: "tile bytes",
      headers: {
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "br",
      },
    },
    "_budget/ledger.json": { body: "{}" },
    "weather/2026/12/17.json.xz": { body: "x" },
    "horizons/wasatch-2-1/2/11/21.bin": {
      body: "horizon bytes",
      headers: {
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "br",
      },
    },
    "horizons/wasatch-2-1/manifest.json": {
      body: '{"format":"facet-horizons/1"}',
      headers: {
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Type": "application/json",
      },
    },
    "conditions/index.json": {
      body: '{"format":"facet-conditions-index/1"}',
      headers: { "Cache-Control": "public, max-age=300", "Content-Type": "application/json" },
    },
    "conditions/snow-depth/2026/12/20/0600/grid.bin": {
      body: "grid bytes",
      headers: {
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "br",
      },
    },
    "resorts/wasatch-1/runs.json": {
      body: '{"runs":[]}',
      headers: {
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Type": "application/json",
      },
    },
  });
  const stored = new Map();
  cache = {
    stored,
    async match(request) {
      return stored.get(request.url)?.clone();
    },
    async put(request, response) {
      stored.set(request.url, response);
    },
  };
  globalThis.caches = { default: cache };
  pending = [];
});

async function ask(path, init = {}) {
  const response = await worker.fetch(
    new Request(HOST + path, init),
    { BUCKET: bucket },
    {
      waitUntil: (promise) => pending.push(promise),
    },
  );
  await Promise.all(pending);
  return response;
}

test("a tile comes back with the headers the upload set", async () => {
  const response = await ask(`/${TILE}`, {
    headers: { Origin: "https://carsonbentley.github.io" },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "tile bytes");
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  assert.equal(response.headers.get("Content-Encoding"), "br");
  assert.equal(response.headers.get("ETag"), '"abc123"');
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    "https://carsonbentley.github.io",
  );
  assert.equal(response.headers.get("Vary"), "Origin");
});

test("the second request for a tile does not reach the bucket", async () => {
  await ask(`/${TILE}`);
  const again = await ask(`/${TILE}`, { headers: { Origin: "http://localhost:5173" } });
  assert.equal(await again.text(), "tile bytes");
  assert.equal(again.headers.get("Access-Control-Allow-Origin"), "http://localhost:5173");
  assert.deepEqual(bucket.reads, [TILE]);
});

test("a query string is refused without reaching the bucket or the cache", async () => {
  const response = await ask(`/${TILE}?x=123`);
  assert.equal(response.status, 400);
  assert.deepEqual(bucket.reads, []);
  assert.equal(cache.stored.size, 0);
});

test("nothing outside the public folder can be read", async () => {
  for (const path of [
    "/_budget/ledger.json",
    "/",
    "/terrain/",
    "/terrain/../_budget/ledger.json",
    "/terrain/a%20b.bin",
  ]) {
    const response = await ask(path);
    assert.equal(response.status, 404, path);
  }
  assert.deepEqual(bucket.reads, []);
});

test("a very long path is refused without reaching the bucket", async () => {
  const response = await ask(`/terrain/${"a".repeat(300)}`);
  assert.equal(response.status, 404);
  assert.deepEqual(bucket.reads, []);
});

test("a missing tile is remembered, so asking again costs nothing", async () => {
  const first = await ask("/terrain/wasatch-1/9/9/9.bin");
  const second = await ask("/terrain/wasatch-1/9/9/9.bin");
  assert.equal(first.status, 404);
  assert.equal(second.status, 404);
  assert.equal(second.headers.get("Cache-Control"), "public, max-age=300");
  assert.equal(bucket.reads.length, 1);
});

test("only reading is allowed", async () => {
  for (const method of ["PUT", "POST", "DELETE", "PATCH"]) {
    const response = await ask(`/${TILE}`, { method });
    assert.equal(response.status, 405, method);
  }
  assert.deepEqual(bucket.reads, []);
});

test("another site's page gets no permission to read", async () => {
  const response = await ask(`/${TILE}`, { headers: { Origin: "https://example.com" } });
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
});

test("a preflight is answered without reaching the bucket", async () => {
  const response = await ask(`/${TILE}`, {
    method: "OPTIONS",
    headers: { Origin: "http://localhost:5173" },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "http://localhost:5173");
  assert.equal(response.headers.get("Access-Control-Allow-Methods"), "GET, HEAD");
  assert.deepEqual(bucket.reads, []);
});

test("HEAD has the headers and no body", async () => {
  const response = await ask(`/${TILE}`, { method: "HEAD" });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "");
  assert.equal(response.headers.get("ETag"), '"abc123"');
});

test("a browser that already has the tile is told so", async () => {
  const response = await ask(`/${TILE}`, { headers: { "If-None-Match": '"abc123"' } });
  assert.equal(response.status, 304);
  assert.equal(await response.text(), "");
});

test("a file uploaded without cache headers still gets the long one", async () => {
  bucket = makeBucket({ "terrain/x.bin": { body: "x" } });
  const response = await ask("/terrain/x.bin");
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
});

test("the runs file is served from its own folder", async () => {
  const response = await ask("/resorts/wasatch-1/runs.json", {
    headers: { Origin: "https://carsonbentley.github.io" },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"runs":[]}');
  assert.equal(response.headers.get("Content-Type"), "application/json");
  assert.equal(response.headers.get("Content-Encoding"), null);
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    "https://carsonbentley.github.io",
  );
});

test("a conditions snapshot is served as a tile is, already compressed and kept for good", async () => {
  const path = "/conditions/snow-depth/2026/12/20/0600/grid.bin";
  const response = await ask(path, { headers: { Origin: "https://carsonbentley.github.io" } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "grid bytes");
  assert.equal(response.headers.get("Content-Encoding"), "br");
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    "https://carsonbentley.github.io",
  );
  await ask(path);
  assert.deepEqual(bucket.reads, [path.slice(1)]);
});

test("the conditions index keeps the five minutes the upload gave it", async () => {
  const response = await ask("/conditions/index.json");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=300");
  assert.equal(response.headers.get("Content-Encoding"), null);
});

test("opening conditions opened nothing else", async () => {
  for (const path of [
    "/weather/2026/12/17.json.xz",
    "/_budget/ledger.json",
    "/conditions",
    "/conditions/",
    "/conditions/../weather/2026/12/17.json.xz",
    "/conditionsx/index.json",
  ]) {
    const response = await ask(path);
    assert.equal(response.status, 404, path);
  }
  assert.equal((await ask("/conditions/index.json?now=1")).status, 400);
  assert.deepEqual(bucket.reads, []);
});

test("a horizon file is served as a tile is, already compressed and kept for good", async () => {
  const path = "/horizons/wasatch-2-1/2/11/21.bin";
  const response = await ask(path, { headers: { Origin: "https://carsonbentley.github.io" } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "horizon bytes");
  assert.equal(response.headers.get("Content-Encoding"), "br");
  assert.equal(response.headers.get("Cache-Control"), "public, max-age=31536000, immutable");
  assert.equal(
    response.headers.get("Access-Control-Allow-Origin"),
    "https://carsonbentley.github.io",
  );
  await ask(path);
  assert.deepEqual(bucket.reads, [path.slice(1)]);
});

test("the horizons' manifest is served plain, for Cloudflare to compress", async () => {
  const response = await ask("/horizons/wasatch-2-1/manifest.json");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "application/json");
  assert.equal(response.headers.get("Content-Encoding"), null);
});

test("opening horizons opened nothing else", async () => {
  for (const path of [
    "/horizons",
    "/horizons/",
    "/horizons/../_budget/ledger.json",
    "/horizonsx/wasatch-2-1/manifest.json",
    "/weather/2026/12/17.json.xz",
  ]) {
    const response = await ask(path);
    assert.equal(response.status, 404, path);
  }
  assert.equal((await ask("/horizons/wasatch-2-1/manifest.json?now=1")).status, 400);
  assert.deepEqual(bucket.reads, []);
});
