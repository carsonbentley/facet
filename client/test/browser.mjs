// Starts what the render test needs: a Vite dev server for the client and a
// headless Chrome that has WebGPU without a graphics card.

import { existsSync } from "node:fs";
import puppeteer from "puppeteer-core";
import { createServer } from "vite";

const CLIENT_ROOT = new URL("..", import.meta.url).pathname;

const CHROME_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

// SwiftShader is Chrome's software renderer. These flags make it the WebGPU
// adapter, so the test draws the same way on a laptop and on a CI machine.
const CHROME_FLAGS = [
  "--no-sandbox",
  "--enable-unsafe-webgpu",
  "--ignore-gpu-blocklist",
  "--enable-features=Vulkan",
  "--use-angle=swiftshader",
  "--use-webgpu-adapter=swiftshader",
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

/**
 * Opens the test harness page with `test/probe.ts` reachable from it.
 * Returns the page and a function that shuts everything down.
 */
export async function openHarness() {
  const server = await createServer({
    root: CLIENT_ROOT,
    logLevel: "error",
    // Answer 404 for a file that is not there, as the deployed site does,
    // instead of falling back to index.html.
    appType: "mpa",
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("The dev server did not start");
  const origin = `http://127.0.0.1:${address.port}`;

  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: true,
    args: CHROME_FLAGS,
  });
  const page = await browser.newPage();
  await page.goto(`${origin}/test/harness.html`, { waitUntil: "load" });

  const close = async () => {
    await browser.close();
    await server.close();
  };
  return { page, close };
}

/** Reads a base64 string of little-endian 32-bit floats. */
function floatsFromBase64(text) {
  const bytes = Buffer.from(text, "base64");
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

/**
 * Draws one frame in the page and returns it with color as bytes and depth
 * as floats. `source` is "synthetic" or one pyramid tile as "name/level/column/row".
 * `sunOverrides` changes the sun's azimuth or elevation, in radians.
 */
export async function renderFrame(
  page,
  cameraOverrides,
  width,
  height,
  source = "synthetic",
  sunOverrides = {},
  layerStrengths = {},
) {
  const frame = await page.evaluate(
    async (overrides, w, h, from, sun, layers) => {
      const probe = await import("/test/probe.ts");
      return probe.renderFrame(overrides, w, h, from, sun, layers);
    },
    cameraOverrides,
    width,
    height,
    source,
    sunOverrides,
    layerStrengths,
  );
  return {
    ...frame,
    rgba: Buffer.from(frame.rgba, "base64"),
    depth: floatsFromBase64(frame.depth),
  };
}

/** Draws the test hills with a made-up horizon map. See `renderShadowed` in probe.ts. */
export async function renderShadowed(page, cameraOverrides, width, height, shadowed) {
  const frame = await callProbe(page, "renderShadowed", cameraOverrides, width, height, shadowed);
  return {
    ...frame,
    rgba: Buffer.from(frame.rgba, "base64"),
    depth: floatsFromBase64(frame.depth),
  };
}

/** The heightmap the probe draws for `source`, with heights as floats. */
export async function loadTerrain(page, source = "synthetic") {
  const terrain = await page.evaluate(async (from) => {
    const probe = await import("/test/probe.ts");
    return probe.terrain(from);
  }, source);
  return { ...terrain, heights: floatsFromBase64(terrain.heights) };
}

/** What the app worked out from the manifest of the pyramid under public/tiles/<name>. */
export function pyramidInfo(page, name) {
  return page.evaluate(async (pyramid) => {
    const probe = await import("/test/probe.ts");
    return probe.pyramidInfo(pyramid);
  }, name);
}

/** The message the app's manifest loader fails with for a pyramid folder URL, or null if it loads. */
export function pyramidError(page, baseUrl) {
  return page.evaluate(async (url) => {
    const probe = await import("/test/probe.ts");
    return probe.pyramidError(url);
  }, baseUrl);
}

/** One tile of a pyramid as the app's loader decodes and places it. `key` is "level/column/row". */
export async function pyramidTile(page, name, key) {
  const [level, column, row] = key.split("/").map(Number);
  const tile = await page.evaluate(
    async (pyramid, id) => {
      const probe = await import("/test/probe.ts");
      return probe.pyramidTile(pyramid, id);
    },
    name,
    { level, column, row },
  );
  return { ...tile, key, level, heights: floatsFromBase64(tile.heights) };
}

/**
 * Draws one frame of a pyramid through the app's level selection and
 * streaming. Returns the frame and which tiles it drew. See
 * PyramidShotOptions in probe.ts for `options`.
 */
export async function renderPyramid(page, name, cameraOverrides, width, height, options = {}) {
  const frame = await page.evaluate(
    async (pyramid, overrides, w, h, shot) => {
      const probe = await import("/test/probe.ts");
      return probe.renderPyramid(pyramid, overrides, w, h, shot);
    },
    name,
    cameraOverrides,
    width,
    height,
    options,
  );
  return {
    ...frame,
    rgba: Buffer.from(frame.rgba, "base64"),
    depth: floatsFromBase64(frame.depth),
  };
}

/**
 * Draws the named tiles of a pyramid and no others. See `renderTiles` in
 * probe.ts.
 */
export async function renderTiles(page, name, keys, cameraOverrides, width, height, options = {}) {
  const frame = await page.evaluate(
    async (pyramid, tiles, overrides, w, h, shot) => {
      const probe = await import("/test/probe.ts");
      return probe.renderTiles(pyramid, tiles, overrides, w, h, shot);
    },
    name,
    keys,
    cameraOverrides,
    width,
    height,
    options,
  );
  return {
    ...frame,
    rgba: Buffer.from(frame.rgba, "base64"),
    depth: floatsFromBase64(frame.depth),
  };
}

/** Calls a function of the probe by name with plain arguments, and returns what it returns. */
export function callProbe(page, name, ...args) {
  return page.evaluate(
    async (fn, list) => {
      const probe = await import("/test/probe.ts");
      return probe[fn](...list);
    },
    name,
    args,
  );
}
