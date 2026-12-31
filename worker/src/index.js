// The tile Worker: the only public way to read Facet's storage bucket.
//
// The bucket itself is private. This Worker reads it through a binding and
// answers the page. It runs on the account's free workers.dev address, and
// the free Workers plan stops answering after 100,000 requests in a day, so
// the Worker is also the cap on how many reads the bucket can be billed for.
// See docs/architecture/pipelines/free-tier-budget.md.

/** The pages allowed to read tiles from a browser. */
const ALLOWED_ORIGINS = new Set(["https://carsonbentley.github.io", "http://localhost:5173"]);

/** The only folders of the bucket that are public. */
const PUBLIC_PREFIXES = ["/terrain/", "/resorts/", "/conditions/", "/horizons/"];

const SAFE_PATH = /^[A-Za-z0-9._\/-]{1,200}$/;
const NOT_FOUND_CACHE = "public, max-age=300";
const DEFAULT_CACHE = "public, max-age=31536000, immutable";

function corsHeaders(request) {
  const headers = new Headers({ Vary: "Origin" });
  const origin = request.headers.get("Origin");
  if (origin !== null && ALLOWED_ORIGINS.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  return headers;
}

function plain(status, text, request, extra = {}) {
  const headers = corsHeaders(request);
  headers.set("Content-Type", "text/plain; charset=utf-8");
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(text, { status, headers });
}

// Tiles are stored already compressed, and say so in Content-Encoding.
// "manual" sends those bytes as they are, where the default would compress
// them a second time. A file stored plain, such as JSON, is left to
// Cloudflare to compress for the browser.
function encodingOf(headers) {
  return headers.has("Content-Encoding") ? "manual" : "automatic";
}

/** Reads one object from the bucket. This is the request R2 bills for. */
async function fromBucket(env, key) {
  const object = await env.BUCKET.get(key);
  if (object === null) {
    return new Response("Not found\n", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": NOT_FOUND_CACHE },
    });
  }
  const headers = new Headers();
  // The upload job set Cache-Control, Content-Type and Content-Encoding on
  // the object. They are passed on as they are.
  object.writeHttpMetadata(headers);
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", DEFAULT_CACHE);
  headers.set("ETag", object.httpEtag);
  return new Response(object.body, { headers, encodeBody: encodingOf(headers) });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      const headers = corsHeaders(request);
      headers.set("Access-Control-Allow-Methods", "GET, HEAD");
      headers.set("Access-Control-Max-Age", "86400");
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return plain(405, "Only GET and HEAD\n", request, { Allow: "GET, HEAD, OPTIONS" });
    }
    // A random query string is how someone asks for the same file a million
    // times without a cache ever answering. The page never sends one.
    if (url.search !== "") {
      return plain(400, "No query strings\n", request);
    }
    // Anything outside the public folder is refused without asking the bucket.
    if (
      !PUBLIC_PREFIXES.some((prefix) => url.pathname.startsWith(prefix)) ||
      !SAFE_PATH.test(url.pathname) ||
      url.pathname.endsWith("/")
    ) {
      return plain(404, "Not found\n", request);
    }

    // Cloudflare's cache at this data center answers if it can, and the
    // bucket is not asked. A missing file is remembered too, for five minutes.
    const cacheKey = new Request(url.origin + url.pathname);
    const cache = caches.default;
    let stored = await cache.match(cacheKey);
    if (stored === undefined) {
      stored = await fromBucket(env, url.pathname.slice(1));
      ctx.waitUntil(cache.put(cacheKey, stored.clone()));
    }

    const headers = new Headers(stored.headers);
    for (const [name, value] of corsHeaders(request)) headers.set(name, value);
    const etag = headers.get("ETag");
    if (stored.status === 200 && etag !== null && request.headers.get("If-None-Match") === etag) {
      headers.delete("Content-Encoding");
      headers.delete("Content-Length");
      return new Response(null, { status: 304, headers });
    }
    const body = request.method === "HEAD" ? null : stored.body;
    return new Response(body, { status: stored.status, headers, encodeBody: encodingOf(headers) });
  },
};
