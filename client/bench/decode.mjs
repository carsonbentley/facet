// Measures, in a real browser, how long each candidate tile format takes to
// turn from bytes on the wire into heights the renderer can use. It is the
// second half of the tile encoding benchmark that feeds ADR 010. The first
// half, pipeline/bench/bench_encodings.py, measures size and writes the
// payload files this script serves.
//
// Three things are timed for the Mount Baldy tile at 257, 513 and 1025
// samples a side:
//
//   transport  fetch() of the packed file, where the browser's network stack
//              undoes gzip, brotli or zstd because the server names it in the
//              Content-Encoding header. The same bytes sent uncompressed are
//              the baseline, so the difference is the cost of decompression.
//   stream     gunzip in page code with DecompressionStream, which is how
//              the M1 loader does it.
//   unpack     page code that reverses the byte layout and the predictor and
//              writes heights in meters as 32-bit floats.
//
// It also times the Terrain-RGB PNG route (image decoder, canvas, read the
// pixels back), since that is the usual web-map way to ship heights.
//
// Every decode is compared with the values the Python script stored, so a
// fast wrong decoder cannot win.
//
// Run from client/, after the Python script:
//
//     node bench/decode.mjs
//
// It writes pipeline/bench/results/decode.json and decode.md. Times depend on
// the machine, so the files record which browser and processor they are from.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { cpus } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";

const BENCH = new URL("../../pipeline/bench/", import.meta.url).pathname;
const PAYLOADS = join(BENCH, "data", "payloads");
const RUNS = 25;

const CHROME_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

function findChrome() {
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv) return fromEnv;
  const found = CHROME_CANDIDATES.find((path) => existsSync(path));
  if (!found) {
    throw new Error("Chrome was not found. Set CHROME_PATH to a Chrome or Chromium binary.");
  }
  return found;
}

const ENCODINGS = { gz: "gzip", br: "br", zst: "zstd" };

/**
 * Serves the payload folder. A file ending in .gz, .br or .zst is sent with
 * the matching Content-Encoding, as the storage host would send it, unless
 * the URL ends in "?packed", which sends the packed bytes as they are.
 */
function startServer() {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const name = url.pathname.slice(1);
    const path = join(PAYLOADS, name);
    if (name === "") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end("<!doctype html><title>Tile decode benchmark</title>");
      return;
    }
    if (name.includes("/") || name.includes("..") || !existsSync(path)) {
      response.writeHead(404);
      response.end();
      return;
    }
    const headers = { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" };
    const encoding = ENCODINGS[name.split(".").pop()];
    if (encoding && !url.searchParams.has("packed")) headers["Content-Encoding"] = encoding;
    if (name.endsWith(".png")) headers["Content-Type"] = "image/png";
    response.writeHead(200, headers);
    response.end(readFileSync(path));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

/** Runs in the page. Returns the timings for one tile size. */
async function measure(tile, step, runs) {
  const { size, base, files } = tile;
  const count = size * size;

  const bytesOf = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer());
  const median = (times) => {
    const sorted = [...times].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };
  /** Median time of an async function, after three runs to warm up. */
  const time = async (work) => {
    for (let i = 0; i < 3; i++) await work();
    const times = [];
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      await work();
      times.push(performance.now() - start);
    }
    return Math.round(median(times) * 100) / 100;
  };
  const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

  const expectedBytes = await bytesOf(`${size}-expected.bin`);
  const expected = new Uint16Array(expectedBytes.buffer);

  /**
   * Reverses a layout and a predictor. Fills `stored` with the whole steps
   * and `heights` with meters, in one pass over the tile.
   */
  const unpack = (bytes, predictor, layout, stored, heights) => {
    const words = layout === "u16" ? new Uint16Array(bytes.buffer, bytes.byteOffset, count) : null;
    for (let row = 0, i = 0; row < size; row++) {
      let west = 0;
      for (let column = 0; column < size; column++, i++) {
        let residual = words ? words[i] : bytes[i] | (bytes[count + i] << 8);
        if (layout === "zigzag") residual = (residual >>> 1) ^ -(residual & 1);
        west = (west + residual) & 0xffff;
        const value = predictor === "plane" && row > 0 ? (west + stored[i - size]) & 0xffff : west;
        stored[i] = value;
        heights[i] = base + value * step;
      }
    }
  };

  const result = { size, transport: {}, stream: {}, unpack: {}, png: {} };

  // Transport: the same payload sent four ways. All formats inflate to the
  // same number of bytes, so one payload stands for them all.
  const payload = files["plane-zigzag"];
  const plain = await bytesOf(payload);
  for (const [label, url] of [
    ["none", payload],
    ["gzip", `${payload}.gz`],
    ["brotli", `${payload}.br`],
    ["zstd", `${payload}.zst`],
  ]) {
    try {
      if (!same(await bytesOf(url), plain)) throw new Error("wrong bytes");
      result.transport[label] = await time(() => bytesOf(url));
    } catch (error) {
      result.transport[label] = `failed: ${error.message}`;
    }
  }

  // Stream: gunzip in page code, from bytes already in memory.
  const packed = await bytesOf(`${payload}.gz?packed`);
  const gunzip = async () => {
    const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  };
  if (!same(await gunzip(), plain)) throw new Error("DecompressionStream gave the wrong bytes");
  result.stream.gzip = await time(gunzip);

  // Unpack: every predictor and layout, from bytes already in memory.
  const stored = new Uint16Array(count);
  const heights = new Float32Array(count);
  for (const [name, file] of Object.entries(files)) {
    const [predictor, layout] = name.split("-");
    const bytes = await bytesOf(file);
    stored.fill(0);
    unpack(bytes, predictor, layout, stored, heights);
    if (!same(stored, expected)) throw new Error(`${name} does not decode to the stored values`);
    result.unpack[name] = await time(async () => unpack(bytes, predictor, layout, stored, heights));
  }

  // PNG: the browser's image decoder, then a canvas to get at the pixels.
  const png = await (await fetch(`${size}-terrain-rgb.png`)).blob();
  const canvas = new OffscreenCanvas(size, size);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const fromPng = async () => {
    const bitmap = await createImageBitmap(png, {
      premultiplyAlpha: "none",
      colorSpaceConversion: "none",
    });
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const pixels = context.getImageData(0, 0, size, size).data;
    for (let i = 0; i < count; i++) {
      const value = (pixels[4 * i] << 16) | (pixels[4 * i + 1] << 8) | pixels[4 * i + 2];
      stored[i] = value;
      heights[i] = base + value * step;
    }
  };
  stored.fill(0);
  await fromPng();
  if (!same(stored, expected)) throw new Error("The PNG does not decode to the stored values");
  result.png["terrain-rgb"] = await time(fromPng);

  return result;
}

function table(header, rows) {
  return [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

function report(results) {
  const sizes = results.tiles.map((tile) => tile.size);
  const row = (label, pick) => [label, ...results.tiles.map((tile) => String(pick(tile)))];
  const header = ["", ...sizes.map((size) => `${size} a side`)];
  const first = results.tiles[0];
  return [
    "# Tile decode times in the browser",
    "",
    "Written by `client/bench/decode.mjs`. Do not edit by hand. What the numbers mean is in" +
      " [the benchmark page](../../../docs/benchmarks/tile-encoding.md).",
    "",
    `Milliseconds, the median of ${results.runs} runs, for the Mount Baldy tile at three sizes.` +
      ` Measured in ${results.browser} on ${results.processor}. Times on another machine will` +
      " differ; the comparison between rows is what carries over.",
    "",
    "## Transport",
    "",
    "`fetch()` from a server on the same machine to an `ArrayBuffer`. The browser undoes the" +
      " compression named in `Content-Encoding`. The first row is the same bytes sent" +
      " uncompressed.",
    "",
    table(
      header,
      Object.keys(first.transport).map((key) => row(key, (tile) => tile.transport[key])),
    ),
    "",
    "## Gunzip in page code",
    "",
    "`DecompressionStream` on bytes already in memory, as the M1 loader does.",
    "",
    table(header, [row("gzip", (tile) => tile.stream.gzip)]),
    "",
    "## Unpack",
    "",
    "Page code that reverses the layout and the predictor and writes heights in meters as" +
      " 32-bit floats, from bytes already in memory.",
    "",
    table(
      ["Predictor and layout", ...sizes.map((size) => `${size} a side`)],
      Object.keys(first.unpack).map((key) => row(key, (tile) => tile.unpack[key])),
    ),
    "",
    "## Terrain-RGB PNG",
    "",
    "`createImageBitmap`, draw to an `OffscreenCanvas`, read the pixels back and combine the" +
      " three color bytes. Includes the PNG's own decompression.",
    "",
    table(header, [row("terrain-rgb", (tile) => tile.png["terrain-rgb"])]),
    "",
  ].join("\n");
}

const index = JSON.parse(readFileSync(join(PAYLOADS, "index.json"), "utf8"));
const server = await startServer();
const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: true,
  args: ["--no-sandbox"],
});
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const results = {
    browser: (await browser.version()).replace("HeadlessChrome", "headless Chrome"),
    processor: `${cpus()[0].model.trim()}, ${cpus().length} cores`,
    runs: RUNS,
    tiles: [],
  };
  for (const tile of Object.values(index.tiles)) {
    results.tiles.push(await page.evaluate(measure, tile, index.step, RUNS));
    console.log(`measured ${tile.size}`);
  }
  writeFileSync(join(BENCH, "results", "decode.json"), JSON.stringify(results, null, 2) + "\n");
  writeFileSync(join(BENCH, "results", "decode.md"), report(results));
  console.log(report(results));
} finally {
  await browser.close();
  server.close();
}
