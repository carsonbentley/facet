// Runs inside headless Chrome for the render test. It drives the real camera
// and renderer, but draws into plain textures instead of the canvas so the
// color and depth of every pixel can be copied back and returned to the test.

import { mat4 } from "wgpu-matrix";
import { attachOrbitControls } from "../src/camera/controls";
import {
  cameraPosition,
  createOrbitCamera,
  pan,
  settleOnGround,
  viewProjection,
  type OrbitCamera,
} from "../src/camera/orbit";
import { attachTimeControls } from "../src/conditions/controls";
import {
  BOX,
  createGridCache,
  decodeGrid,
  decodeGrids,
  fetchGrid,
  fetchGrids,
  placeInWorld,
} from "../src/conditions/grid";
import {
  DAILY,
  daysMissingBefore,
  gridUrl,
  HOURLY,
  loadIndex,
  missingBefore,
  mountainTime,
  snapshotsOf,
} from "../src/conditions/snapshots";
import { DEPTH_FORMAT } from "../src/gpu/targets";
import { mountainClock, mountainMoment, mountainWallTime } from "../src/lighting/clock";
import { attachSunControls, type Light } from "../src/lighting/controls";
import {
  BOX_MIDDLE,
  declination,
  equationOfTime,
  gridConvergence,
  placeOnGrid,
  refraction,
  sunAt,
  sunOnGrid,
  sunOverBox,
  sunTimes,
  type Place,
} from "../src/lighting/solar";
import { createDefaultSun, sunDirection, sunLight, type Sun } from "../src/lighting/sun";
import {
  formatMegabytes,
  LAPTOP_TILE_BUDGET,
  PHONE_TILE_BUDGET,
  tileBudgetFor,
  type DeviceHints,
} from "../src/terrain/budget";
import { groundBeyond } from "../src/terrain/corners";
import { createDecodePool, loadTileInWorker, type NormalBaker } from "../src/terrain/decode-pool";
import { coarsenessAfter, EASE_MS } from "../src/terrain/ease";
import { EDGES, mendEdges, UNMENDED, type NormalStrip } from "../src/terrain/edges";
import { decodeTile, unwrapTile } from "../src/terrain/fht1";
import {
  decodeSkylines,
  HORIZON_BEARING_STEP,
  HORIZON_DEGREES,
  HORIZON_DIRECTIONS,
  HORIZON_FIRST_BEARING,
  horizonBytes,
  horizonTexels,
  fetchSkylines,
  unreadable,
  type Skylines,
} from "../src/terrain/fhz1";
import {
  horizonSourceOf,
  mapTileOf,
  partOf,
  type HorizonManifest,
  type HorizonSource,
} from "../src/terrain/horizons";
import {
  createSyntheticHeightmap,
  heightAt,
  heightsInMeters,
  NO_DATA,
  storeHeights,
  type Heightmap,
} from "../src/terrain/heightmap";
import { bakeNormals, normalBytes, normalLayout, NORMAL_TEXEL_BYTES } from "../src/terrain/normals";
import {
  createTerrainRenderer,
  tileGpuBytes,
  type LayerControls,
  type HorizonPart,
  type TerrainRenderer,
  type TerrainTile,
} from "../src/terrain/renderer";
import { LAYERS } from "../src/layers";
import type { Layer } from "../src/layers/layer";
import { pickRun } from "../src/layers/pick";
import {
  describeStroke,
  runsPainter,
  strokesOf,
  type RunsFile,
  type Stroke,
} from "../src/layers/runs";
import { attachLayerControls } from "../src/layers/controls";
import {
  createPyramid,
  loadPyramid,
  loadPyramidTile,
  placeTile,
  tileKey,
  type Pyramid,
  type PyramidManifest,
  type TileId,
  type TileLoader,
} from "../src/terrain/pyramid";
import {
  createStreamedTerrain,
  type StreamedTerrain,
  type TileMemory,
} from "../src/terrain/stream";
import {
  fullDetailDistance,
  offScreenTest,
  selectTiles,
  type SelectionView,
} from "../src/terrain/select";
import { defaultViewOf, openingViewOf } from "../src/terrain/view";

export interface ProbeFrame {
  width: number;
  height: number;
  /** The matrix the frame was drawn with, column-major, as the shader sees it. */
  viewProjection: number[];
  /** Its inverse, for turning a pixel back into a ray. */
  inverseViewProjection: number[];
  /** The camera position in world meters. */
  eye: number[];
  /** The unit vector toward the sun that the frame was lit with. */
  sunDirection: number[];
  /** How much of its light the sun gave, from 0 to 1. */
  sunLight: number;
  /** The color image as RGBA bytes, top row first, base64 encoded. */
  rgba: string;
  /** The depth buffer as little-endian 32-bit floats, top row first, base64 encoded. */
  depth: string;
  /**
   * The distance the ground was morphed by (`fullDetailDistance` in
   * select.ts), or 0 if every tile was drawn with its own samples.
   */
  fullDetailDistance: number;
  /** Every WebGPU error raised while creating the renderer or drawing. */
  errors: string[];
}

/** The heightmap that was drawn, with the heights base64 encoded. */
export interface ProbeTerrain extends Omit<Heightmap, "stored" | "normals"> {
  /** Heights in meters as little-endian 32-bit floats, NaN for no data, base64 encoded. */
  heights: string;
  /** Bytes the heightmap's own heights take on the page. */
  storedBytes: number;
}

/** A heightmap as a test reads it: its 16-bit heights turned into meters. */
function forTest({ stored, normals: _normals, ...heightmap }: Heightmap): ProbeTerrain {
  return {
    ...heightmap,
    heights: toBase64(new Uint8Array(heightsInMeters({ stored, ...heightmap }).buffer)),
    storedBytes: stored.byteLength,
  };
}

/**
 * What to draw: "synthetic" for the made-up hills, or one tile of a pyramid
 * under public/tiles as "name/level/column/row", which is fetched and
 * decoded the way the app does it and then drawn on its own.
 */
export type ProbeSource = string;

interface Scene {
  heightmap: Heightmap;
  /** The camera a frame starts from before the test's changes are applied. */
  camera: OrbitCamera;
}

const COLOR_FORMAT: GPUTextureFormat = "rgba8unorm";
const BYTES_PER_PIXEL = 4;
/** WebGPU requires rows in a texture-to-buffer copy to be padded to this. */
const ROW_ALIGNMENT = 256;

const SYNTHETIC: ProbeSource = "synthetic";
const scenes = new Map<ProbeSource, Promise<Scene>>();
const tiles = new Map<ProbeSource, TerrainTile>();
let rendererPromise: Promise<TerrainRenderer & LayerControls> | undefined;
let devicePromise: Promise<GPUDevice> | undefined;

function getDevice(): Promise<GPUDevice> {
  devicePromise ??= (async () => {
    if (!("gpu" in navigator)) throw new Error("This browser has no navigator.gpu");
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("No WebGPU adapter is available in this browser");
    return adapter.requestDevice();
  })();
  return devicePromise;
}

function getRenderer(device: GPUDevice): Promise<TerrainRenderer & LayerControls> {
  rendererPromise ??= Promise.resolve(createTerrainRenderer(device, COLOR_FORMAT, LAYERS));
  return rendererPromise;
}

/** The page's layers as a test can read them, and what the shader compiler said of the shader they make. */
export async function layerInfo() {
  const renderer = await getRenderer(await getDevice());
  return {
    layers: renderer.layers.map(({ id, title, stage, legend, note }) => ({
      id,
      title,
      stage,
      legend,
      note: note ?? "",
    })),
    shaderErrors: await renderer.shaderErrors(),
  };
}

/** What the layers panel shows for one layer, and how strongly the renderer draws it. */
interface ProbeLayerSwitch {
  id: string;
  title: string;
  checked: boolean;
  strength: number;
  legendShown: boolean;
  /** True if the switch cannot be used: the layer has not got what it shows. */
  disabled: boolean;
  legend: { color: string; label: string }[];
  /** The layer's note under its legend, or "" if it has none. */
  note: string;
}

/**
 * Takes the layers panel out of the app's own index.html, attaches the
 * app's switches to it over a renderer of its own, and clicks the switches
 * named in `clicks` one after another the way a person would. Returns what
 * the panel shows before the first click and after each. The layers in
 * `waiting` start as not available. A click named "+id" is not a click:
 * it tells the panel the layer is available, and "-id" that it is not.
 */
export async function clickLayerSwitches(clicks: string[], waiting: string[] = []) {
  const html = await (await fetch("/index.html")).text();
  const panel = new DOMParser().parseFromString(html, "text/html").querySelector("#layers");
  if (!(panel instanceof HTMLElement)) throw new Error("index.html has no #layers panel");
  const hiddenInPage = panel.hidden;
  // The app's own stylesheet, so that what it hides and shows is what is read.
  const sheet = document.createElement("link");
  sheet.rel = "stylesheet";
  sheet.href = "/src/style.css";
  await new Promise((resolve, reject) => {
    sheet.addEventListener("load", resolve);
    sheet.addEventListener("error", () => reject(new Error("style.css did not load")));
    document.head.append(sheet);
  });
  document.body.append(document.adoptNode(panel));

  const renderer = createTerrainRenderer(await getDevice(), COLOR_FORMAT, LAYERS);
  let changes = 0;
  const controls = attachLayerControls(panel, renderer, () => changes++, waiting);
  const read = (): ProbeLayerSwitch[] =>
    [...panel.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].map((box) => {
      const id = box.dataset.layer ?? "";
      const legend = box.parentElement?.nextElementSibling;
      if (!(legend instanceof HTMLElement)) throw new Error(`${id} has no legend`);
      return {
        id,
        title: box.parentElement?.textContent ?? "",
        checked: box.checked,
        strength: renderer.layerStrength(id),
        legendShown: getComputedStyle(legend).display !== "none",
        disabled: box.disabled,
        legend: [...legend.querySelectorAll("li:not(.legend-note)")].map((entry) => ({
          color: entry.querySelector<HTMLElement>(".swatch")?.style.background ?? "",
          label: entry.textContent ?? "",
        })),
        note: legend.querySelector(".legend-note")?.textContent ?? "",
      };
    });

  const states = [read()];
  for (const id of clicks) {
    if (id.startsWith("+") || id.startsWith("-")) {
      controls.setAvailable(id.slice(1), id.startsWith("+"));
    } else {
      const box = panel.querySelector<HTMLInputElement>(`input[data-layer="${id}"]`);
      if (!box) throw new Error(`The layers panel has no switch for ${id}`);
      box.click();
    }
    states.push(read());
  }
  const result = { hiddenInPage, panelHidden: panel.hidden, states, changes };
  panel.remove();
  sheet.remove();
  return result;
}

/**
 * What the shader compiler says of a renderer made with the page's layers
 * and one more, `id`, whose piece of shader is `wgsl`.
 */
export async function shaderErrorsWith(id: string, wgsl: string): Promise<string[]> {
  const device = await getDevice();
  device.pushErrorScope("validation");
  const extra = { id, title: id, legend: [], stage: "ground" as const, wgsl };
  const errors = await createTerrainRenderer(device, COLOR_FORMAT, [
    ...LAYERS,
    extra,
  ]).shaderErrors();
  await device.popErrorScope();
  return errors;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Copies a texture with 4 bytes per pixel back to the CPU, without row padding. */
async function readTexture(device: GPUDevice, texture: GPUTexture): Promise<Uint8Array> {
  const { width, height } = texture;
  const bytesPerRow = Math.ceil((width * BYTES_PER_PIXEL) / ROW_ALIGNMENT) * ROW_ALIGNMENT;
  const readback = device.createBuffer({
    label: "probe readback",
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const encoder = device.createCommandEncoder({ label: "probe readback" });
  encoder.copyTextureToBuffer({ texture }, { buffer: readback, bytesPerRow }, [width, height]);
  device.queue.submit([encoder.finish()]);

  await readback.mapAsync(GPUMapMode.READ);
  const padded = new Uint8Array(readback.getMappedRange());
  const pixels = new Uint8Array(width * height * BYTES_PER_PIXEL);
  for (let row = 0; row < height; row++) {
    const start = row * bytesPerRow;
    pixels.set(
      padded.subarray(start, start + width * BYTES_PER_PIXEL),
      row * width * BYTES_PER_PIXEL,
    );
  }
  readback.unmap();
  readback.destroy();
  return pixels;
}

async function loadScene(source: ProbeSource): Promise<Scene> {
  if (source === SYNTHETIC) {
    return { heightmap: createSyntheticHeightmap(), camera: createOrbitCamera() };
  }
  const [name = "", level, column, row] = source.split("/");
  const id = { level: Number(level), column: Number(column), row: Number(row) };
  const pyramid = await getPyramid(name);
  if (!pyramid.has(id)) throw new Error(`The pyramid ${name} has no tile ${tileKey(id)}`);
  const heightmap = await loadPyramidTile(pyramid, id);
  return { heightmap, camera: defaultViewOf(heightmap) };
}

function getScene(source: ProbeSource): Promise<Scene> {
  let scene = scenes.get(source);
  if (!scene) {
    scene = loadScene(source);
    scenes.set(source, scene);
  }
  return scene;
}

/** The terrain that frames of `source` draw. */
export async function terrain(source: ProbeSource = SYNTHETIC): Promise<ProbeTerrain> {
  const { heightmap } = await getScene(source);
  return forTest(heightmap);
}

/** One thing a person does to the light panel. Left-out fields are left alone. */
export interface LightStep {
  /** Turn the switch for the real sun on or off. */
  real?: boolean;
  /** Put this in the date field: "2026-12-21", or "" to empty it. */
  date?: string;
  /** Drag the time slider to this many minutes after midnight. */
  minutes?: number;
}

/** What the light panel shows, and the sun it has set. */
export interface ProbeLight {
  panelHidden: boolean;
  real: boolean;
  /** Whether the date and the time are out of sight. */
  whenHidden: boolean;
  date: string;
  minutes: number;
  timeText: string;
  timeSpoken: string | null;
  note: string;
  /** The sun the frame would be lit with: radians, bearing from the grid's north. */
  sun: Sun;
  direction: number[];
  /** How much of its light that sun gives, from 0 to 1. */
  light: number;
  /** How many times the panel has asked for a frame. */
  changes: number;
  /** What it last said about which light it is on. */
  told: Light | null;
}

/**
 * Takes the light panel out of the app's own index.html, attaches the app's
 * controls to it as if the page had been opened at `now`, and does `steps`
 * to it the way a person would. Returns the panel as it opened and as it
 * was after each step.
 */
export async function workLightPanel(
  now: number,
  steps: LightStep[],
): Promise<{ opened: ProbeLight; after: ProbeLight[] }> {
  const html = await (await fetch("/index.html")).text();
  const panel = new DOMParser().parseFromString(html, "text/html").querySelector("#sun");
  if (!(panel instanceof HTMLElement)) throw new Error("index.html has no #sun panel");
  document.body.append(document.adoptNode(panel));

  const sun = createDefaultSun();
  let changes = 0;
  let light: Light | undefined;
  attachSunControls(
    panel,
    sun,
    (told) => {
      changes++;
      light = told;
    },
    now,
  );
  const input = (id: string) => {
    const found = panel.querySelector<HTMLInputElement>(id);
    if (!found) throw new Error(`The light panel has no ${id}`);
    return found;
  };
  const real = input("#sun-real");
  const date = input("#sun-date");
  const time = input("#sun-time");
  const look = (): ProbeLight => ({
    panelHidden: panel.hidden !== false,
    real: real.checked,
    whenHidden: panel.querySelector<HTMLElement>("#sun-when")?.hidden !== false,
    date: date.value,
    minutes: time.valueAsNumber,
    timeText: panel.querySelector<HTMLOutputElement>("#sun-time-text")?.value ?? "",
    timeSpoken: time.getAttribute("aria-valuetext"),
    note: panel.querySelector("#sun-note")?.textContent ?? "",
    sun: { ...sun },
    direction: sunDirection(sun),
    light: sunLight(sun),
    changes,
    told: light ? { ...light } : null,
  });

  const opened = look();
  const after = steps.map((step) => {
    if (step.real !== undefined && step.real !== real.checked) {
      real.checked = step.real;
      real.dispatchEvent(new Event("change", { bubbles: true }));
    }
    if (step.date !== undefined) {
      date.value = step.date;
      date.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (step.minutes !== undefined) {
      time.value = String(step.minutes);
      time.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return look();
  });
  panel.remove();
  return { opened, after };
}

/**
 * The app's mountain clock: for each [date, minutes after midnight], the
 * moment it stands for, and that moment read back as a wall time and as
 * the page says it. Null where the date is no date.
 */
export function mountainMoments(asked: [string, number][]) {
  return asked.map(([date, minutes]) => {
    const moment = mountainMoment(date, minutes);
    if (moment === null) return null;
    return { moment, wall: mountainWallTime(moment), spoken: mountainClock(moment) };
  });
}

/** What a frame is drawn with. */
interface Shot {
  camera: OrbitCamera;
  sun: Sun;
  width: number;
  height: number;
  /** Whether far ground is drawn in the shape of coarser levels, as the app draws a pyramid. */
  morph?: boolean;
  /** The renderer to draw with, if not the one made with the page's layers. */
  renderer?: TerrainRenderer;
  /** The sun that casts shadows, if the ground casts any. */
  shadow?: Sun;
}

/**
 * Draws one frame into offscreen textures and copies it back. `pick` is
 * called inside the error scope, so an error while creating or uploading a
 * tile is reported with the frame.
 */
async function capture(
  shot: Shot,
  pick: (renderer: TerrainRenderer, matrix: Float32Array) => Promise<TerrainTile[]>,
): Promise<ProbeFrame> {
  const { camera, width, height } = shot;
  const device = await getDevice();
  const errors: string[] = [];
  const onUncaptured = (event: GPUUncapturedErrorEvent) => errors.push(event.error.message);
  device.addEventListener("uncapturederror", onUncaptured);
  device.pushErrorScope("validation");

  const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
  const size = [width, height];
  const color = device.createTexture({ label: "probe color", size, format: COLOR_FORMAT, usage });
  const depth = device.createTexture({ label: "probe depth", size, format: DEPTH_FORMAT, usage });

  const matrix = viewProjection(camera, width / height);
  const towardSun = sunDirection(shot.sun);
  const renderer = shot.renderer ?? (await getRenderer(device));
  const eye = cameraPosition(camera);
  const detail = shot.morph ? fullDetailDistance(height / (2 * Math.tan(camera.fovY / 2))) : 0;
  renderer.render(
    { color: color.createView(), depth: depth.createView() },
    {
      viewProjection: matrix,
      sunDirection: towardSun,
      sunLight: sunLight(shot.sun),
      shadow: shot.shadow,
      eye,
      morph: shot.morph ? { eye, fullDetailDistance: detail } : undefined,
    },
    await pick(renderer, matrix),
  );

  const colorBytes = await readTexture(device, color);
  const depthBytes = await readTexture(device, depth);

  const scopeError = await device.popErrorScope();
  if (scopeError) errors.push(scopeError.message);
  color.destroy();
  depth.destroy();
  device.removeEventListener("uncapturederror", onUncaptured);

  return {
    width,
    height,
    viewProjection: Array.from(matrix),
    inverseViewProjection: Array.from(mat4.inverse(matrix)),
    eye,
    sunDirection: Array.from(towardSun),
    sunLight: sunLight(shot.sun),
    fullDetailDistance: detail,
    rgba: toBase64(colorBytes),
    depth: toBase64(depthBytes),
    errors,
  };
}

/**
 * Draws one frame of `source` with its starting camera, changed by
 * `overrides`, and the app's starting sun, changed by `sunOverrides`.
 */
export async function renderFrame(
  overrides: Partial<OrbitCamera>,
  width: number,
  height: number,
  source: ProbeSource = SYNTHETIC,
  sunOverrides: Partial<Sun> = {},
  layerStrengths: Record<string, number> = {},
): Promise<ProbeFrame> {
  const scene = await getScene(source);
  const shot = {
    camera: { ...scene.camera, ...overrides },
    sun: { ...createDefaultSun(), ...sunOverrides },
    width,
    height,
  };
  // Layers are on for this frame only: every other frame of the tests is
  // the ground with no layer.
  const layered = await getRenderer(await getDevice());
  for (const [id, strength] of Object.entries(layerStrengths)) layered.setLayer(id, strength);
  try {
    // One uploaded tile per terrain, made on its first frame.
    return await capture(shot, async (renderer) => {
      let tile = tiles.get(source);
      if (!tile) {
        tile = renderer.createTile(scene.heightmap);
        tiles.set(source, tile);
      }
      return [tile];
    });
  } finally {
    for (const id of Object.keys(layerStrengths)) layered.setLayer(id, 0);
  }
}

/** A layer for the tests that shows its picture of a tile as it is, over the lit ground. */
const STAMP: Layer = {
  id: "stamp",
  title: "Stamp",
  legend: [],
  stage: "ink",
  picture: true,
  wgsl: `
fn layer_stamp(surface: Surface, values: LayerValues) -> vec4f {
  return picture_at(layer_stamp_picture, surface);
}
`,
};
let stampedPromise: Promise<TerrainRenderer & LayerControls> | undefined;

/** A rectangle of a picture, in shares of its width and height from the top left, and its CSS color. */
export interface PaintedRect {
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
}

/**
 * Draws one frame of `source` as `renderFrame` does, with a renderer that
 * has the page's layers and one more, which shows a picture of the tile:
 * `rects` filled on a clear canvas of `size` pixels a side. With `rects`
 * null the tile is given no picture. `again` puts the tile on the GPU and
 * frees all of it once before the frame, so the frame is of a tile whose
 * picture had to be made a second time. `camera` changes the starting view.
 *
 * Returns the frame with how many times the picture was made, the bytes
 * the tile held on the GPU when drawn, and what the compiler said.
 */
export async function renderPainted(
  source: ProbeSource,
  width: number,
  height: number,
  rects: PaintedRect[] | null,
  options: {
    size?: number;
    strength?: number;
    again?: boolean;
    camera?: Partial<OrbitCamera>;
  } = {},
) {
  const device = await getDevice();
  stampedPromise ??= Promise.resolve(
    createTerrainRenderer(device, COLOR_FORMAT, [...LAYERS, STAMP]),
  );
  const renderer = await stampedPromise;
  const scene = await getScene(source);
  const size = options.size ?? 64;
  let painted = 0;
  const tile = renderer.createTile(scene.heightmap);
  if (rects) {
    tile.paint("stamp", () => {
      painted += 1;
      const canvas = new OffscreenCanvas(size, size);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("no 2D canvas off screen");
      for (const rect of rects) {
        context.fillStyle = rect.color;
        context.fillRect(rect.x * size, rect.y * size, rect.width * size, rect.height * size);
      }
      return canvas;
    });
  }
  if (options.again) {
    tile.upload();
    tile.release("all");
  }
  const freed = tile.gpuBytes;
  renderer.setLayer("stamp", options.strength ?? 1);
  let gpuBytes = 0;
  try {
    const frame = await capture(
      {
        camera: { ...scene.camera, ...options.camera },
        sun: createDefaultSun(),
        width,
        height,
        renderer,
      },
      async () => {
        tile.upload();
        gpuBytes = tile.gpuBytes;
        return [tile];
      },
    );
    return {
      ...frame,
      painted,
      gpuBytes,
      freed,
      bareBytes: tileGpuBytes(scene.heightmap.size),
      shaderErrors: await renderer.shaderErrors(),
    };
  } finally {
    renderer.setLayer("stamp", 0);
    tile.destroy();
  }
}

// The tile pyramid. Frames of it go through the app's own manifest loader,
// tile decoder, level selection and streaming, with real fetches from the
// dev server.

const pyramids = new Map<string, Promise<Pyramid>>();

/**
 * A quarter of the world cut out of a pyramid: everything from a point on
 * toward one of north-east, south-east, south-west and north-west. What is
 * left of a square built area is an L, with an inside corner at the point.
 */
interface Cut {
  x: number;
  y: number;
  /** 1 if the quarter lies east of the point, -1 if west, and the same for north and south. */
  east: number;
  north: number;
}

/** The cut of each pyramid that has one. */
const cuts = new WeakMap<Pyramid, Cut>();

/**
 * A pyramid named "alta-dev without ne of 255.5,255.5" is alta-dev with the
 * quarter north-east of world (255.5, 255.5) cut out, as a build of the rest
 * alone would have made it. A tile with no cell outside the quarter is
 * not in its manifest, and the others have no data inside it: `cutLoader`.
 */
const CUT_NAME = /^(.+) without (n|s)(e|w) of (-?[\d.]+),(-?[\d.]+)$/;

async function cutPyramid(name: string, match: RegExpMatchArray): Promise<Pyramid> {
  const [, from, north, east, x, y] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const whole = await getPyramid(from);
  const cut = {
    x: Number(x),
    y: Number(y),
    east: east === "e" ? 1 : -1,
    north: north === "n" ? 1 : -1,
  };
  const inside = (id: TileId) => {
    const { west, north: top, side } = whole.footprint(id);
    return (
      Math.min((west - cut.x) * cut.east, (west + side - cut.x) * cut.east) >= 0 &&
      Math.min((top - cut.y) * cut.north, (top - side - cut.y) * cut.north) >= 0
    );
  };
  const manifest = {
    ...whole.manifest,
    levels: whole.manifest.levels.map((level) => ({
      ...level,
      tiles: level.tiles.filter(([column, row]) => !inside({ level: level.level, column, row })),
    })),
  };
  const pyramid = createPyramid(manifest, `/tiles/${from}/`);
  if (name === from) throw new Error("A cut pyramid needs a name of its own");
  cuts.set(pyramid, cut);
  return pyramid;
}

function getPyramid(name: string): Promise<Pyramid> {
  let pyramid = pyramids.get(name);
  if (!pyramid) {
    const cut = name.match(CUT_NAME);
    pyramid = cut ? cutPyramid(name, cut) : loadPyramid(`/tiles/${name}/`);
    pyramids.set(name, pyramid);
  }
  return pyramid;
}

/**
 * Loads a tile of a cut pyramid as its file would have it: the samples
 * inside the quarter that was cut out have no data, and the tile's lowest
 * and highest height, its count of missing samples and its normals are
 * those of what is left. A sample on the cut's own two lines keeps its
 * height, as the edge sample of a tile beside the cut that it is.
 */
function cutLoader(load: TileLoader): TileLoader {
  return async (pyramid, id, signal) => {
    const heightmap = await load(pyramid, id, signal);
    const cut = cuts.get(pyramid);
    if (!cut) return heightmap;
    const { size, spacing, west, north, stored, base, step } = heightmap;
    let changed = false;
    for (let row = 0; row < size; row++) {
      if ((north - row * spacing - cut.y) * cut.north <= 0) continue;
      for (let column = 0; column < size; column++) {
        if ((west + column * spacing - cut.x) * cut.east <= 0) continue;
        stored[row * size + column] = NO_DATA;
        changed = true;
      }
    }
    if (!changed) return heightmap;
    let low = NO_DATA;
    let high = 0;
    let missing = 0;
    for (const value of stored) {
      if (value === NO_DATA) missing++;
      else {
        low = Math.min(low, value);
        high = Math.max(high, value);
      }
    }
    if (missing === stored.length) throw new Error(`Tile ${tileKey(id)} is all cut away`);
    heightmap.minHeight = base + low * step;
    heightmap.maxHeight = base + high * step;
    heightmap.missing = missing;
    heightmap.normals = bakeNormals(heightsInMeters(heightmap), size, spacing);
    return heightmap;
  };
}

const loadCutTile = cutLoader(loadPyramidTile);
const loadCutTileInWorker = cutLoader(loadTileInWorker);

/** What the app worked out from a pyramid's manifest. */
export async function pyramidInfo(name: string) {
  const pyramid = await getPyramid(name);
  const { worldOrigin, extent, roots, manifest } = pyramid;
  const all = manifest.levels.flatMap(({ level, tiles: list }) =>
    list.map(([column, row]) => ({ level, column, row })),
  );
  return {
    worldOrigin,
    extent,
    roots: roots.map(tileKey),
    camera: defaultViewOf(extent),
    footprints: Object.fromEntries(all.map((id) => [tileKey(id), pyramid.footprint(id)])),
    urls: Object.fromEntries(all.map((id) => [tileKey(id), pyramid.url(id)])),
  };
}

/**
 * How the page opens on a pyramid, from its manifest alone: the camera,
 * the ground its target is kept inside, and where `settleOnGround` puts
 * each of `targets` when no ground is known.
 */
export function openingOf(manifest: PyramidManifest, targets: [number, number][] = []) {
  const pyramid = createPyramid(manifest, "nowhere/");
  const camera = openingViewOf(pyramid);
  const kept = targets.map(([x, y]) => {
    const moved = { ...camera, target: [x, y, camera.target[2]] as OrbitCamera["target"] };
    settleOnGround(moved, pyramid.bounds, () => undefined);
    return moved.target.slice(0, 2);
  });
  return {
    camera,
    whole: defaultViewOf(pyramid.extent),
    bounds: pyramid.bounds,
    worldOrigin: pyramid.worldOrigin,
    kept,
  };
}

/** The message loading a pyramid's manifest fails with, or null if it loads. */
export async function pyramidError(baseUrl: string): Promise<string | null> {
  try {
    await loadPyramid(baseUrl);
    return null;
  } catch (error) {
    return String(error);
  }
}

/** The message loading one tile of a pyramid fails with, or null if it loads. */
export async function pyramidTileError(name: string, id: TileId): Promise<string | null> {
  try {
    await loadPyramidTile(await getPyramid(name), id);
    return null;
  } catch (error) {
    return String(error);
  }
}

/** One tile as the app's loader decodes it, placed in the world. */
export async function pyramidTile(name: string, id: TileId): Promise<ProbeTerrain> {
  const heightmap = await loadCutTile(await getPyramid(name), id);
  return forTest(heightmap);
}

export interface PyramidShotOptions {
  /** Skirt depth in cells. The app's own when left out. */
  skirtCells?: number;
  /** False leaves the ground open where it ends, as it was before it had walls. */
  walls?: boolean;
  /** False tells no tile the ground past its corners, as it was before issue 95. */
  closeCorners?: boolean;
  /** Tiles finer than this level fail to load, as if the network dropped them. */
  finestLevel?: number;
  /** Stop after this many rounds of fetching, to see a view before it is final. */
  rounds?: number;
  /** Frames with the same session share loaded tiles. A new name starts with none. */
  session?: string;
  /** False works a tile's freed normals out again only in the frame that draws it, on the page. */
  bakeAhead?: boolean;
  /** The most the session's tiles may take, in bytes. The app's laptop budget when left out. */
  budget?: number;
  /** Frames off screen before a tile in use loses its heightmap texture, and its normals. The app's when left out. */
  idleFrames?: number;
  longIdleFrames?: number;
  sun?: Partial<Sun>;
  /**
   * False draws every tile with its own samples as they are. Left out, far
   * ground is morphed toward the coarser levels, as on the page.
   */
  morph?: boolean;
  /**
   * Milliseconds a tile that goes on screen late is eased in over. Left
   * out it is 0 and not the app's: every tile is drawn at once as its
   * distance alone has it, which is the picture a view comes to rest on.
   */
  easeMs?: number;
  /**
   * Moves the clock that easing goes by on by this many milliseconds
   * before the frame. Each session has a clock of its own, which moves
   * only this way, so a frame can be drawn at an exact time into an ease.
   */
  waitMs?: number;
  /**
   * False leaves the normals on tile edges one-sided, as they were before
   * they were mended across the edge. Left out, they are mended as on the page.
   */
  mendEdges?: boolean;
  /** Milliseconds of tile work in a frame after which no more edges are mended, in place of the app's. 0 mends one tile at most. */
  mendMsPerFrame?: number;
  /**
   * False draws the frame as soon as its tiles are there, as the page
   * does, with edges still to mend if the frame's time for them ran out.
   * Left out, frames of the view follow until none are left, and that
   * resting picture is drawn.
   */
  rest?: boolean;
  /**
   * True lets the tiles an earlier frame asked for arrive before this one
   * picks its tiles. A frame stopped early by `rounds` leaves tiles on
   * their way, and without this the next frame may or may not have them.
   */
  landed?: boolean;
  /** How strongly each layer is on for this frame, by id. Left out, none is. */
  layers?: Record<string, number>;
  /**
   * Runs and lifts for the runs layer to draw, as the resort pipeline's
   * file has them. The stream gives each tile its picture of them as the
   * page does. Give a `session` with it: a stream keeps its lines.
   */
  runs?: RunsFile;
  /**
   * True holds the lines back until the view's tiles are loaded and then
   * has the stream paint them again, as the page does when the lines come
   * after the tiles.
   */
  runsLate?: boolean;
  /**
   * The address of a conditions grid to give the snow depth layer for
   * this frame, laid over the box where the pyramid's world has it, as
   * the page lays a snapshot.
   */
  snow?: string;
  /**
   * True has the ground cast shadows for the frame's sun, from the horizon
   * files kept with the tests: the stream asks for the maps of the view's
   * tiles and the frame is drawn once they are here. Left out, the stream
   * is told to cast none.
   */
  shadows?: boolean;
}

/** What paints the runs layer's picture of a tile from `strokes`, as the page does it. */
function paintRuns(tile: TerrainTile, strokes: readonly Stroke[], picked?: Stroke): void {
  const { west, north, size, spacing } = tile.heightmap;
  const ground = { west, north, reach: (size - 1) * spacing };
  tile.paint("runs", runsPainter(strokes, ground, picked));
}

/**
 * What a click at each of `points` picks, with the page's own picking: the
 * points are pixels from the top left of a view `width` by `height`, seen
 * with the camera `renderTiles` gives the same overrides, over one tile of
 * a pyramid as the only ground. For each, the OpenStreetMap number of the
 * run or lift and the line the page shows for it, or null.
 */
export async function pickOnTile(
  name: string,
  key: string,
  runs: RunsFile,
  overrides: Partial<OrbitCamera>,
  width: number,
  height: number,
  points: [number, number][],
) {
  const pyramid = await getPyramid(name);
  const [level, column, row] = key.split("/").map(Number) as [number, number, number];
  const heightmap = await loadPyramidTile(pyramid, { level, column, row });
  const camera = { ...defaultViewOf(pyramid.extent), ...overrides };
  const strokes = strokesOf(runs, pyramid.worldOrigin);
  const ground = (x: number, y: number) => heightAt(heightmap, x, y);
  return points.map(([x, y]) => {
    const stroke = pickRun(strokes, camera, { width, height }, x, y, ground);
    return stroke ? { osm: stroke.osm, says: describeStroke(stroke) } : null;
  });
}

export interface PyramidFrame extends ProbeFrame {
  /** The tiles that were drawn, as "level/column/row". */
  drawn: string[];
  /** Tiles the view still waited for when it was drawn. */
  waiting: number;
  /** Whether the stream said a tile on screen was still being eased in. */
  easing: boolean;
  /** Whether the stream said edges were still to be mended. */
  mending: boolean;
  /** The tiles the stream took to be close to being drawn, as "level/column/row". */
  soon: string[];
  /**
   * For each drawn tile, in the order of `drawn`, the finest level of its
   * normals that is measured across each edge: north, east, south, west.
   * Null for an edge that is one-sided at every level.
   */
  mendedFrom: (number | null)[][];
  /** How many levels coarser than its own samples each drawn tile was told to be drawn, in the order of `drawn`. */
  coarseness: number[];
  /** How many times new tiles were fetched before the frame was drawn. */
  rounds: number;
  failures: string[];
  /** What the stream held after the frame, as the app counts it. */
  memory: TileMemory;
  /** Tiles the renderer has made for this stream and not yet been told to free. */
  live: string[];
  /** Every fetch the stream has started, in order. A tile fetched twice is listed twice. */
  fetched: string[];
  /** Every horizon file the stream has asked for, in order, as "level/column/row". */
  horizonsFetched: string[];
  /** Horizon maps the view still waited for when it was drawn. */
  shadowsWaiting: number;
}

/** A stream, and what the probe saw it ask of the loader and the renderer. */
interface WatchedStream {
  stream: StreamedTerrain;
  live: Set<string>;
  fetched: string[];
  /** What each tile was last told by `ease`. */
  eased: Map<string, number>;
  /** The clock the stream eases by, in milliseconds. It moves only when a frame asks it to. */
  clock: { now: number };
  /** The runs and lifts the stream's tiles are painted with, once it has them. */
  lines: { strokes: Stroke[] | undefined };
}

/**
 * The renderer with its tiles watched: `live` holds the tiles made through
 * it whose `destroy` has not been called. A tile is named by its footprint,
 * which the caller turns back into an address.
 */
function watchTiles(
  renderer: TerrainRenderer,
  nameOf: (heightmap: Heightmap) => string,
  live: Set<string>,
  eased = new Map<string, number>(),
): TerrainRenderer {
  return {
    render: renderer.render.bind(renderer),
    createHorizonMap: renderer.createHorizonMap.bind(renderer),
    createTile(heightmap, tileOptions) {
      const tile = renderer.createTile(heightmap, tileOptions);
      const key = nameOf(heightmap);
      live.add(key);
      // The renderer's own tile is handed on, because it draws by parts of
      // the tile that are not in the interface.
      const free = tile.destroy.bind(tile);
      tile.destroy = () => {
        live.delete(key);
        free();
      };
      const ease = tile.ease.bind(tile);
      tile.ease = (coarseness) => {
        eased.set(key, coarseness);
        ease(coarseness);
      };
      return tile;
    },
  };
}

function nameIn(pyramid: Pyramid): (heightmap: Heightmap) => string {
  return ({ spacing, west, north }) =>
    tileKey(pyramid.tileAt(Math.log2(spacing), west + spacing, north - spacing));
}

const streams = new Map<string, WatchedStream>();
/** The stream the latest pyramid frame was drawn from. */
let lastStream: StreamedTerrain | undefined;

/** The stream a pyramid's frames with these options are drawn from, made on first use. */
function watchedStream(
  name: string,
  pyramid: Pyramid,
  renderer: TerrainRenderer,
  options: PyramidShotOptions,
): WatchedStream {
  // Streams are kept between frames, as the page keeps its tiles.
  const {
    skirtCells,
    walls,
    closeCorners,
    finestLevel = 0,
    budget,
    idleFrames,
    longIdleFrames,
    easeMs = 0,
  } = options;
  const streamKey = `${name} ${skirtCells} ${walls} ${closeCorners} ${finestLevel} ${budget} ${idleFrames} ${longIdleFrames} ${easeMs} ${options.mendEdges} ${options.mendMsPerFrame} ${options.bakeAhead} ${options.session}`;
  let watched = streams.get(streamKey);
  if (!watched) {
    const live = new Set<string>();
    const fetched: string[] = [];
    const eased = new Map<string, number>();
    const clock = { now: 0 };
    const lines: { strokes: Stroke[] | undefined } = { strokes: undefined };
    const made = createStreamedTerrain(
      pyramid,
      watchTiles(renderer, nameIn(pyramid), live, eased),
      () => {},
      {
        skirtCells,
        walls,
        closeCorners,
        budget,
        idleFrames,
        longIdleFrames,
        easeMs,
        mendEdges: options.mendEdges,
        mendMsPerFrame: options.mendMsPerFrame,
        now: () => clock.now,
        // Tiles are asked for only where the camera is, whatever the test's clock does.
        tileMs: 0,
        paint: (tile) => {
          if (lines.strokes) paintRuns(tile, lines.strokes);
        },
        bake: options.bakeAhead === false ? false : undefined,
        // The app's own loader: the decode workers.
        load: (from, id, signal) => {
          fetched.push(tileKey(id));
          return id.level < finestLevel
            ? Promise.reject(new Error("dropped by the test"))
            : loadCutTileInWorker(from, id, signal);
        },
      },
    );
    watched = { stream: made, live, fetched, eased, clock, lines };
    streams.set(streamKey, watched);
  }
  return watched;
}

/**
 * Has a stream pick the tiles for a view. Tiles are fetched round by round,
 * as they would be on the page while the camera rests, until the view wants
 * nothing more or `maxRounds` have passed.
 */
async function settle(
  stream: StreamedTerrain,
  view: SelectionView,
  maxRounds = Infinity,
  rest = true,
) {
  let rounds = 0;
  let picked = stream.frame(view);
  while ((picked.waiting > 0 || picked.shadowsWaiting > 0) && rounds < maxRounds) {
    await stream.idle();
    rounds++;
    if (rounds > 40) throw new Error("The view kept asking for tiles and never settled");
    picked = stream.frame(view);
  }
  // A frame spends only so long measuring edges again. The resting picture
  // has them all, and has back every tile's normals a worker was asked for,
  // so that what the next view finds does not depend on a worker's speed.
  const unrested = () => (picked.mending || picked.memory.remaking > 0) && picked.waiting === 0;
  for (let frames = 0; rest && unrested(); frames++) {
    if (frames > 1000) throw new Error("The view's edges were never all mended");
    if (picked.memory.remaking > 0) await new Promise((resolve) => setTimeout(resolve, 1));
    picked = stream.frame(view);
  }
  return { picked, rounds };
}

function selectionViewOf(camera: OrbitCamera, width: number, height: number): SelectionView {
  return {
    eye: cameraPosition(camera),
    viewProjection: viewProjection(camera, width / height),
    pixelsPerRadian: height / (2 * Math.tan(camera.fovY / 2)),
  };
}

/**
 * Draws one frame of a pyramid from its opening camera, changed by
 * `overrides`. Tiles are fetched round by round until the view wants
 * nothing more.
 */
export async function renderPyramid(
  name: string,
  overrides: Partial<OrbitCamera>,
  width: number,
  height: number,
  options: PyramidShotOptions = {},
): Promise<PyramidFrame> {
  const pyramid = await getPyramid(name);
  const camera = { ...defaultViewOf(pyramid.extent), ...overrides };
  const sun = { ...createDefaultSun(), ...options.sun };
  const shot = {
    camera,
    sun,
    width,
    height,
    morph: options.morph !== false,
    shadow: options.shadows ? sun : undefined,
  };
  let shadowsWaiting = 0;
  let drawn: string[] = [];
  let waiting = 0;
  let easing = false;
  let mending = false;
  let soon: string[] = [];
  let mendedFrom: (number | null)[][] = [];
  let rounds = 0;
  let failures: string[] = [];
  let memory: TileMemory | undefined;
  let watched: WatchedStream | undefined;

  const layered = await getRenderer(await getDevice());
  const strengths = Object.entries(options.layers ?? {});
  for (const [id, strength] of strengths) layered.setLayer(id, strength);
  if (options.snow) {
    const grid = await fetchGrid(options.snow);
    layered.setGrid("snow_depth", {
      ...grid,
      stored: [grid.stored],
      ...placeInWorld(grid, pyramid.worldOrigin),
    });
  }
  const frame = await capture(shot, async (renderer) => {
    watched = watchedStream(name, pyramid, renderer, options);
    const { stream, lines } = watched;
    lastStream = stream;
    stream.castShadows(options.shadows ? fixtureHorizons(pyramid) : undefined);
    watched.clock.now += options.waitMs ?? 0;
    if (options.landed) await stream.idle();
    const view = selectionViewOf(camera, width, height);
    if (options.runs && !lines.strokes) {
      if (options.runsLate) await settle(stream, view, options.rounds, options.rest !== false);
      lines.strokes = strokesOf(options.runs, pyramid.worldOrigin);
      stream.repaint();
    }
    const settled = await settle(
      stream,
      selectionViewOf(camera, width, height),
      options.rounds,
      options.rest !== false,
    );
    const { picked } = settled;
    rounds = settled.rounds;
    drawn = picked.ids.map(tileKey);
    waiting = picked.waiting;
    shadowsWaiting = picked.shadowsWaiting;
    easing = picked.easing;
    mending = picked.mending;
    soon = picked.soon.map(tileKey);
    mendedFrom = picked.tiles.map((tile) =>
      tile.mendedFrom.map((level) => (Number.isFinite(level) ? level : null)),
    );
    failures = stream.failures();
    memory = picked.memory;
    return picked.tiles;
  });
  for (const [id] of strengths) layered.setLayer(id, 0);
  if (options.snow) layered.setGrid("snow_depth", undefined);
  if (!memory || !watched) throw new Error("The frame was not drawn");
  return {
    ...frame,
    drawn,
    waiting,
    easing,
    mending,
    soon,
    mendedFrom,
    coarseness: drawn.map((key) => watched?.eased.get(key) ?? 0),
    rounds,
    failures,
    memory,
    live: [...watched.live],
    fetched: [...watched.fetched],
    horizonsFetched: watched.stream.horizonsFetched(),
    shadowsWaiting,
  };
}

/**
 * Draws the named tiles of a pyramid, "level/column/row", and no others,
 * whatever selection would have picked for the view: a tile on its own, or
 * the four finer tiles that cover the same ground. No skirts. Far ground
 * is morphed as on the page unless `morph` is false. The normals on an
 * edge two of the tiles share are mended across it, as the stream mends
 * them, unless `mendEdges` is false.
 */
export async function renderTiles(
  name: string,
  keys: string[],
  overrides: Partial<OrbitCamera>,
  width: number,
  height: number,
  options: Pick<PyramidShotOptions, "sun" | "morph" | "mendEdges"> & {
    /** How strongly each layer is on for this frame, by id. Left out, none is. */
    layers?: Record<string, number>;
    /** Runs and lifts for the runs layer to draw on these tiles. */
    runs?: RunsFile;
    /** The OpenStreetMap number of the one of them that is picked. */
    picked?: number;
  } = {},
): Promise<ProbeFrame & { pictureBytes: number[] }> {
  const pyramid = await getPyramid(name);
  const { manifest } = pyramid;
  const shot = {
    camera: { ...defaultViewOf(pyramid.extent), ...overrides },
    sun: { ...createDefaultSun(), ...options.sun },
    width,
    height,
    morph: options.morph !== false,
  };
  const made: TerrainTile[] = [];
  const strokes = options.runs ? strokesOf(options.runs, pyramid.worldOrigin) : undefined;
  let pictureBytes: number[] = [];
  const layered = await getRenderer(await getDevice());
  const strengths = Object.entries(options.layers ?? {});
  for (const [id, strength] of strengths) layered.setLayer(id, strength);
  const frame = await capture(shot, async (renderer) => {
    for (const key of keys) {
      const [level, column, row] = key.split("/").map(Number) as [number, number, number];
      const heightmap = await loadPyramidTile(pyramid, { level, column, row });
      const tile = renderer.createTile(heightmap, {
        colorRange: [manifest.minHeight, manifest.maxHeight],
      });
      if (strokes) {
        paintRuns(
          tile,
          strokes,
          strokes.find(({ osm }) => osm === options.picked),
        );
      }
      made.push(tile);
    }
    if (options.mendEdges !== false) {
      const side = manifest.tileSamples - 1;
      for (const tile of made) {
        const { west, north, spacing } = tile.heightmap;
        const reach = side * spacing;
        // North, east, south, west: the tile of the same level whose corner is there.
        const corners = [
          [west, north + reach],
          [west + reach, north],
          [west, north - reach],
          [west - reach, north],
        ] as const;
        const beside = corners.map(
          ([x, y]) =>
            made.find(
              ({ heightmap }) =>
                heightmap.spacing === spacing && heightmap.west === x && heightmap.north === y,
            )?.heightmap,
        );
        tile.upload();
        tile.mendEdges(beside);
      }
    }
    // What each tile holds on the GPU beyond a bare tile: its layers' pictures.
    pictureBytes = made.map((tile) => {
      tile.upload();
      return tile.gpuBytes - tileGpuBytes(tile.heightmap.size);
    });
    return made;
  });
  for (const [id] of strengths) layered.setLayer(id, 0);
  for (const tile of made) tile.destroy();
  return { ...frame, pictureBytes };
}

/**
 * The tiles a frame of `renderPyramid` with the same arguments would draw,
 * as "level/column/row", without drawing it.
 */
export async function selectPyramid(
  name: string,
  overrides: Partial<OrbitCamera>,
  width: number,
  height: number,
  options: PyramidShotOptions = {},
): Promise<string[]> {
  const pyramid = await getPyramid(name);
  const camera = { ...defaultViewOf(pyramid.extent), ...overrides };
  const renderer = await getRenderer(await getDevice());
  const { stream } = watchedStream(name, pyramid, renderer, options);
  const { picked } = await settle(stream, selectionViewOf(camera, width, height), options.rounds);
  return picked.ids.map(tileKey);
}

/** The app's ease time, and how far up a tile still is at each of `times` after starting `start` levels up. */
export function easeCurve(start: number, times: number[], easeMs = EASE_MS) {
  return { easeMs: EASE_MS, left: times.map((ms) => coarsenessAfter(start, ms, easeMs)) };
}

/** The app's tile budgets, and which of them it picks for a device. */
export function budgets(devices: DeviceHints[]) {
  return {
    laptop: LAPTOP_TILE_BUDGET,
    phone: PHONE_TILE_BUDGET,
    picked: devices.map(tileBudgetFor),
    text: formatMegabytes(LAPTOP_TILE_BUDGET),
  };
}

export interface FlightOptions {
  width: number;
  height: number;
  /** The most the tiles may take, in bytes. */
  budget: number;
  /** Frames off screen before a tile in use loses its heightmap texture, and its normals. The app's when left out. */
  idleFrames?: number;
  longIdleFrames?: number;
  /** The cameras of the flight, in order. Left-out fields are the opening view's. */
  path: Partial<OrbitCamera>[];
  /**
   * Rounds of fetching between one camera and the next. 0 lets each view
   * finish loading, as if the camera rested there.
   */
  roundsPerStep: number;
  /** How far beyond the screen's edge tiles are asked for. The app's when left out. */
  aheadMargin?: number;
  /**
   * How many frames after it is asked for a worker has a tile's normals
   * back. 3 when left out. 0 leaves normals to the frame that draws the
   * tile, on the page's thread.
   */
  bakeFrames?: number;
  /**
   * How long a tile is taken to be on its way, in milliseconds, with each
   * camera of the path `frameMs` after the one before. Tiles are then
   * asked for where the camera will be after that long. Left out, they are
   * asked for only where it is.
   */
  tileMs?: number;
  frameMs?: number;
  /**
   * True flies with cast shadows on: every tile from 4 m samples up has a
   * horizon file, made on the spot, and the maps are counted with the
   * bytes the app's renderer gives one.
   */
  shadows?: boolean;
}

export interface FlightLog {
  /** After each view of the flight: what was held, and how many tiles were on screen. */
  steps: (TileMemory & { drawn: number; waiting: number })[];
  /** How many tiles were fetched over the whole flight. */
  fetched: number;
  /** How many horizon files were asked for over the whole flight, and one map's bytes. */
  horizonsFetched: number;
  mapBytes: number;
  /** One tile's bytes when it has its textures, and when it has only its heights. */
  tileBytes: number;
  bareBytes: number;
  /** Faults found on the way. Empty for a sound flight. */
  faults: string[];
}

/** Places a side of the horizon maps `fly` makes up: a published file's. */
const FLOWN_PLACES = 129;

/** Made-up relief for `fly`: ridges 6 to 8 km apart, between 1,400 m and 3,400 m. */
function madeUpHeight(x: number, y: number): number {
  return 2400 + 700 * Math.sin(x / 1000) * Math.cos(y / 1300) + 300 * Math.sin(y / 400 + x / 700);
}

/**
 * Flies a camera over a pyramid given only its manifest, through the app's
 * selection and stream, with no network and no GPU: each tile the stream
 * asks for is made on the spot from made-up relief, and the renderer only
 * counts. This is how a pyramid too large to keep with the tests, the whole
 * range, is flown.
 */
export async function fly(manifest: PyramidManifest, options: FlightOptions): Promise<FlightLog> {
  const pyramid = createPyramid(manifest, "nowhere/");
  const { tileSamples } = manifest;
  const live = new Set<string>();
  const faults: string[] = [];
  let fetched = 0;
  const counting = countingRenderer();
  const { bakeFrames = 3 } = options;
  let frames = 0;
  /** Counted milliseconds: `frameMs` on for each camera of the path. */
  let clock = 0;
  /** Normals asked for, each with the frame it is back in. */
  let baking: { due: number; finish: () => void }[] = [];
  const stream = createStreamedTerrain(
    pyramid,
    watchTiles(counting, nameIn(pyramid), live),
    () => {},
    {
      budget: options.budget,
      idleFrames: options.idleFrames,
      longIdleFrames: options.longIdleFrames,
      easeMs: 0,
      aheadMargin: options.aheadMargin,
      tileMs: options.tileMs ?? 0,
      now: () => clock,
      // A level skyline at every place: only its bytes are counted.
      loadSkylines: async () => ({
        places: FLOWN_PLACES,
        directions: HORIZON_DIRECTIONS,
        firstBearing: HORIZON_FIRST_BEARING,
        bearingStep: HORIZON_BEARING_STEP,
        angleStep: HORIZON_DEGREES / 255,
        stored: new Uint8Array(0),
      }),
      bake:
        bakeFrames > 0 &&
        ((heightmap, signal) =>
          new Promise((resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("given up")));
            const finish = () => resolve(new Int8Array(normalBytes(heightmap.size)));
            baking.push({ due: frames + bakeFrames, finish });
          })),
      load: async (from, id) => {
        fetched++;
        const { west, north, spacing, side } = from.footprint(id);
        // The heights selection reads are the tile's lowest and highest.
        let minHeight = Infinity;
        let maxHeight = -Infinity;
        for (let i = 0; i <= 8; i++) {
          for (let j = 0; j <= 8; j++) {
            const height = madeUpHeight(west + (side * i) / 8, north - (side * j) / 8);
            minHeight = Math.min(minHeight, height);
            maxHeight = Math.max(maxHeight, height);
          }
        }
        // Flat ground at the lowest of them: every stored value is 0.
        const stored = new Uint16Array(tileSamples * tileSamples);
        return {
          size: tileSamples,
          spacing,
          west,
          north,
          stored,
          base: minHeight,
          step: 0.01,
          minHeight,
          maxHeight,
          missing: 0,
        };
      },
    },
  );

  if (options.shadows) {
    stream.castShadows({
      firstLevel: 2,
      topLevel: Math.max(...manifest.levels.map(({ level }) => level)),
      has: (id) => id.level >= 2 && pyramid.has(id),
      url: tileKey,
    });
  }
  const steps: FlightLog["steps"] = [];
  const bareBytes = tileSamples * tileSamples * Uint16Array.BYTES_PER_ELEMENT;
  const tileBytes = bareBytes + tileGpuBytes(tileSamples);
  for (const [step, overrides] of options.path.entries()) {
    const camera = { ...defaultViewOf(pyramid.extent), ...overrides };
    const view = {
      eye: cameraPosition(camera),
      viewProjection: viewProjection(camera, options.width / options.height),
      pixelsPerRadian: options.height / (2 * Math.tan(camera.fovY / 2)),
    };
    // Normals that are due are back before the frame, and the stream has heard of them.
    const landNormals = async () => {
      frames++;
      const back = baking.filter(({ due }) => due <= frames);
      if (back.length === 0) return;
      baking = baking.filter(({ due }) => due > frames);
      for (const { finish } of back) finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await landNormals();
    clock += options.frameMs ?? 0;
    let picked = stream.frame(view);
    for (let round = 0; picked.waiting > 0 || picked.shadowsWaiting > 0; round++) {
      if (options.roundsPerStep > 0 && round >= options.roundsPerStep) break;
      if (round > 60) throw new Error(`View ${step} kept asking for tiles and never settled`);
      await stream.idle();
      await landNormals();
      picked = stream.frame(view);
    }
    const { memory } = picked;
    if (live.size !== memory.tiles) {
      faults.push(
        `view ${step}: ${live.size} tiles are on the GPU and ${memory.tiles} are counted`,
      );
    }
    for (const id of picked.ids) {
      if (!live.has(tileKey(id)))
        faults.push(`view ${step}: ${tileKey(id)} is drawn after being freed`);
    }
    steps.push({ ...memory, drawn: picked.ids.length, waiting: picked.waiting });
  }
  return {
    steps,
    fetched,
    horizonsFetched: stream.horizonsFetched().length,
    mapBytes: horizonBytes(FLOWN_PLACES),
    tileBytes,
    bareBytes,
    faults,
  };
}

/**
 * A renderer with no GPU that draws nothing and only counts: a tile has
 * the bytes the app's renderer reports for it, from `upload` until `release`.
 */
function countingRenderer(): TerrainRenderer {
  return {
    render() {},
    // A map has the bytes the app's renderer reports for it.
    createHorizonMap: ({ places, directions }) => ({
      bytes: horizonBytes(places, directions),
      destroy() {},
    }),
    createTile(heightmap) {
      const { size } = heightmap;
      let heights = false;
      let normals = false;
      return {
        heightmap,
        get gpuBytes() {
          const all = tileGpuBytes(size);
          return normals ? (heights ? all : all - size * size * 2) : 0;
        },
        upload(what) {
          normals = true;
          heightmap.normals = undefined;
          if (what !== "normals") heights = true;
        },
        release(what) {
          heights = false;
          if (what === "heights") return;
          normals = false;
          heightmap.normals = undefined;
        },
        ease() {},
        closeCorners() {},
        // Mended already, as far as the stream can tell: nothing here has normals.
        mendedFrom: [0, 0, 0, 0],
        mendEdges: () => true,
        paint() {},
        shadeFrom() {},
        destroy() {},
      };
    },
  };
}

// The decode workers.

/** A pool whose traffic with its workers is counted. */
interface WatchedPool {
  load: TileLoader;
  bake: NormalBaker;
  /** Workers started. */
  workers: number;
  /** "load", "bake" and "cancel" messages posted to the workers. */
  loads: number;
  bakes: number;
  cancels: number;
  /** Answers the workers sent back. */
  replies: number;
}

function startDecodeWorker(): Worker {
  return new Worker(new URL("../src/terrain/decode-worker.ts", import.meta.url), {
    type: "module",
  });
}

function watchPool(count: number, start: () => Worker = startDecodeWorker): WatchedPool {
  const watched: WatchedPool = {
    ...createDecodePool(count, () => {
      const worker = start();
      watched.workers++;
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (
        message: { type: string },
        transfer?: Transferable[] | StructuredSerializeOptions,
      ) => {
        if (message.type === "load") watched.loads++;
        else if (message.type === "bake") watched.bakes++;
        else watched.cancels++;
        post(message, Array.isArray(transfer) ? transfer : []);
      };
      worker.addEventListener("message", () => watched.replies++);
      return worker;
    }),
    workers: 0,
    loads: 0,
    bakes: 0,
    cancels: 0,
    replies: 0,
  };
  return watched;
}

/** Runs `work` and returns the URLs the page itself fetched meanwhile. Workers' fetches are not the page's. */
async function pageFetchesDuring(work: () => Promise<void>): Promise<string[]> {
  const urls: string[] = [];
  const real = window.fetch;
  window.fetch = (input, init) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return real(input, init);
  };
  try {
    await work();
  } finally {
    window.fetch = real;
  }
  return urls;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function sameBytes<T extends Int8Array | Uint16Array>(a: T, b: T): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/**
 * A small heightmap given as plain numbers in meters, with null for a
 * sample with no data, as the app keeps it in 16 bits: the heights read
 * back, and the ground height the camera finds at each of `spots`, which
 * are counted in samples east and south of the north-west one.
 */
export function storedHeights(heights: (number | null)[], size: number, spots: [number, number][]) {
  const heightmap: Heightmap = {
    size,
    spacing: 1,
    west: 0,
    north: 0,
    ...storeHeights(Float32Array.from(heights, (height) => height ?? NaN)),
  };
  return {
    step: heightmap.step,
    base: heightmap.base,
    minHeight: Number.isFinite(heightmap.minHeight) ? heightmap.minHeight : null,
    maxHeight: Number.isFinite(heightmap.maxHeight) ? heightmap.maxHeight : null,
    missing: heightmap.missing,
    storedBytes: heightmap.stored.byteLength,
    heights: Array.from(heightsInMeters(heightmap), (height) =>
      Number.isNaN(height) ? null : height,
    ),
    ground: spots.map(([east, south]) => heightAt(heightmap, east, -south) ?? null),
  };
}

/**
 * The normal texture the app works out for a small heightmap given as
 * plain numbers, with null for a sample with no data, and how it is laid out.
 */
export function bakedNormals(heights: (number | null)[], size: number, spacing: number) {
  const bytes = bakeNormals(
    Float32Array.from(heights, (height) => height ?? NaN),
    size,
    spacing,
  );
  return { ...normalLayout(size), bytes: Array.from(bytes), gpuBytes: tileGpuBytes(size) };
}

/** Writes strips over normals laid out as `bakeNormals` returns them, as the renderer writes them over the texture. */
function writeStrips(normals: Int8Array, size: number, strips: readonly NormalStrip[]): void {
  const row = normalLayout(size).width * NORMAL_TEXEL_BYTES;
  for (const { x, y, width, height, data } of strips) {
    for (let r = 0; r < height; r++) {
      const from = r * width * NORMAL_TEXEL_BYTES;
      normals.set(
        data.subarray(from, from + width * NORMAL_TEXEL_BYTES),
        (y + r) * row + x * NORMAL_TEXEL_BYTES,
      );
    }
  }
}

/** A small made-up tile for `mendedNormals`: heights as plain numbers, null for no data. */
export interface PatchOfGround {
  heights: (number | null)[];
  size: number;
  spacing: number;
  west: number;
  north: number;
}

/**
 * The normal texture of the first of `tiles`, worked out from its own
 * heights and then mended across its edges, once for each entry of
 * `steps`. An entry names the tile beside each edge by its place in
 * `tiles`, in the order north, east, south, west, with null for none.
 * Returns the texture after the last step, and after each step the levels
 * each edge is mended from (null for not at all) and how many strips were
 * written.
 */
export function mendedNormals(tiles: PatchOfGround[], steps: (number | null)[][]) {
  const heightmaps = tiles.map(({ heights, ...placed }): Heightmap => ({
    ...placed,
    ...storeHeights(Float32Array.from(heights, (height) => height ?? NaN)),
  }));
  const own = heightmaps[0] as Heightmap;
  const bytes = bakeNormals(heightsInMeters(own), own.size, own.spacing);
  let mendedFrom: number[] = EDGES.map(() => UNMENDED);
  const log = steps.map((step) => {
    const mended = mendEdges(
      own,
      step.map((index) => (index === null ? undefined : heightmaps[index])),
      mendedFrom,
    );
    writeStrips(bytes, own.size, mended.strips);
    mendedFrom = mended.mendedFrom;
    return {
      mendedFrom: mendedFrom.map((level) => (Number.isFinite(level) ? level : null)),
      strips: mended.strips.length,
    };
  });
  return { ...normalLayout(own.size), bytes: Array.from(bytes), log };
}

/**
 * What the first of `tiles` is told of the ground past its north-east and
 * its south-west corner (`groundBeyond` in corners.ts), with null for no
 * ground. `across` names the tile that covers the ground across each of
 * the two corners by its place in `tiles`, with null for none.
 */
export function groundPastCorners(tiles: PatchOfGround[], across: (number | null)[]) {
  const heightmaps = tiles.map(({ heights, ...placed }): Heightmap => ({
    ...placed,
    ...storeHeights(Float32Array.from(heights, (height) => height ?? NaN)),
  }));
  const beyond = groundBeyond(
    heightmaps[0] as Heightmap,
    across.map((index) => (index === null ? undefined : heightmaps[index])),
  );
  return Array.from(beyond, (height) => (Number.isNaN(height) ? null : height));
}

/**
 * Loads tiles through a pool of `workers` decode workers, all at once.
 * Returns each as the pool handed it over, and what the page did meanwhile.
 */
export async function workerTiles(name: string, ids: TileId[], workers: number) {
  const pyramid = await getPyramid(name);
  const pool = watchPool(workers);
  let heightmaps: Heightmap[] = [];
  const pageFetches = await pageFetchesDuring(async () => {
    heightmaps = await Promise.all(ids.map((id) => pool.load(pyramid, id)));
  });
  return {
    tiles: heightmaps.map((heightmap) => ({
      ...forTest(heightmap),
      // The worker's normals against the same tile's worked out here on the page.
      normalBytes: heightmap.normals?.byteLength,
      normalsAsOnPage:
        heightmap.normals !== undefined &&
        sameBytes(
          heightmap.normals,
          bakeNormals(heightsInMeters(heightmap), heightmap.size, heightmap.spacing),
        ),
    })),
    pageFetches,
    workers: pool.workers,
    loads: pool.loads,
    replies: pool.replies,
  };
}

/** The message loading one tile through a decode worker fails with, or null if it loads. */
export async function workerTileError(name: string, id: TileId): Promise<string | null> {
  try {
    await watchPool(1).load(await getPyramid(name), id);
    return null;
  } catch (error) {
    return String(error);
  }
}

/**
 * Asks one worker for a tile and gives it up at once, then asks the same
 * worker for `next`. Returns how the first request ended and what the
 * worker was told and answered.
 */
export async function cancelWorkerTile(name: string, id: TileId, next: TileId) {
  const pyramid = await getPyramid(name);
  const pool = watchPool(1);
  const controller = new AbortController();
  const first = pool.load(pyramid, id, controller.signal).then(
    () => "loaded",
    (error: unknown) => (error instanceof DOMException ? error.name : String(error)),
  );
  controller.abort();
  const ended = await first;
  const after = await pool.load(pyramid, next);
  // Time for an answer to the first request to come, if the worker carried on with it.
  await sleep(300);
  const already = new AbortController();
  already.abort();
  const refused = await pool.load(pyramid, id, already.signal).then(
    () => "loaded",
    (error: unknown) => (error instanceof DOMException ? error.name : String(error)),
  );
  return {
    ended,
    refused,
    nextSamples: after.stored.length,
    loads: pool.loads,
    cancels: pool.cancels,
    replies: pool.replies,
  };
}

/**
 * Has a worker work out again the normals of tiles the page holds, as the
 * stream does for a tile that lost them. Returns how they compare with the
 * page's own, whether the page still has each tile's heights, and how a
 * request given up and one to a pool with no workers end.
 */
export async function workerBakes(name: string, ids: TileId[]) {
  const pyramid = await getPyramid(name);
  const pool = watchPool(2);
  const ended = (work: Promise<unknown>) =>
    work.then(
      () => "baked",
      (error: unknown) => (error instanceof DOMException ? error.name : String(error)),
    );
  const heightmaps = await Promise.all(ids.map((id) => pool.load(pyramid, id)));
  const repliesToLoads = pool.replies;
  const before = heightmaps.map(({ stored }) => stored.slice());
  const baked = await Promise.all(heightmaps.map((heightmap) => pool.bake(heightmap)));
  const tiles = heightmaps.map((heightmap, i) => ({
    asOnPage: sameBytes(
      baked[i] as Int8Array,
      bakeNormals(heightsInMeters(heightmap), heightmap.size, heightmap.spacing),
    ),
    // The normals the tile arrived with are left alone: the stream decides what becomes of the new ones.
    arrivedWith: heightmap.normals !== undefined && heightmap.normals !== baked[i],
    heightsKept: sameBytes(heightmap.stored, before[i] as Uint16Array),
  }));
  const replies = pool.replies - repliesToLoads;

  const [first] = heightmaps as [Heightmap];
  const controller = new AbortController();
  const givenUp = ended(pool.bake(first, controller.signal));
  controller.abort();
  const already = new AbortController();
  already.abort();
  const refused = ended(pool.bake(first, already.signal));
  // The worker goes on to the next all the same.
  const next = await ended(pool.bake(first));

  const broken = watchPool(1, () => new Worker("/no-such-worker.js", { type: "module" }));
  const withoutWorkers = await ended(broken.bake(first));
  const afterwards = await ended(broken.bake(first));
  return {
    tiles,
    bakes: pool.bakes,
    replies,
    givenUp: await givenUp,
    refused: await refused,
    next,
    withoutWorkers,
    afterwards,
  };
}

/**
 * Loads tiles through a pool whose worker script does not exist. Returns
 * the tiles, and the URLs the page fetched to get them itself.
 */
export async function brokenWorkerTiles(name: string, ids: TileId[]) {
  const pyramid = await getPyramid(name);
  const pool = watchPool(2, () => new Worker("/no-such-worker.js", { type: "module" }));
  let heightmaps: Heightmap[] = [];
  const pageFetches = await pageFetchesDuring(async () => {
    // The first two are with the worker when it fails. The rest come after.
    const early = Promise.all(ids.slice(0, 2).map((id) => pool.load(pyramid, id)));
    heightmaps = [...(await early)];
    for (const id of ids.slice(2)) heightmaps.push(await pool.load(pyramid, id));
  });
  return {
    tiles: heightmaps.map(forTest),
    pageFetches,
    workers: pool.workers,
    replies: pool.replies,
  };
}

export interface MovedView {
  /** The 1 m tiles on their way when the camera moved. */
  onTheWay: string[];
  /** The tiles given up in the frame that moved it. */
  givenUp: string[];
  /** The tiles that frame started in their place. */
  startedOnMove: string[];
  failuresAfterMove: string[];
  /** Tiles drawn at the second view, and back at the first, when each had finished loading. */
  drawnAtSecond: string[];
  drawnBack: string[];
  /** Every fetch started, in order. */
  fetched: string[];
  failures: string[];
  memoryTiles: number;
  live: string[];
}

/**
 * Moves a camera from one view to another while the first view's 1 m tiles
 * are still on their way, then lets everything load and goes back. No
 * network and no GPU: coarse tiles arrive at once as flat ground, and 1 m
 * tiles wait until `release`. A tile given up rejects as a real fetch does.
 */
export async function moveWhileLoading(
  name: string,
  first: Partial<OrbitCamera>,
  second: Partial<OrbitCamera>,
  width: number,
  height: number,
): Promise<MovedView> {
  const pyramid = await getPyramid(name);
  const { tileSamples } = pyramid.manifest;
  // Flat ground at the height the cameras look at, so that they are as close to it as they mean to be.
  const ground = (first.target ?? [0, 0, 0])[2];
  const live = new Set<string>();
  const fetched: string[] = [];
  const givenUp: string[] = [];
  let held: { key: string; release(): void }[] = [];
  let holding = true;
  const counting = countingRenderer();
  const stream = createStreamedTerrain(
    pyramid,
    watchTiles(counting, nameIn(pyramid), live),
    () => {},
    {
      tileMs: 0,
      load: (from, id, signal) => {
        const key = tileKey(id);
        fetched.push(key);
        const { west, north, spacing } = from.footprint(id);
        const stored = new Uint16Array(tileSamples * tileSamples);
        const flat = {
          size: tileSamples,
          spacing,
          west,
          north,
          stored,
          base: ground,
          step: 0.01,
          minHeight: ground,
          maxHeight: ground,
          missing: 0,
        };
        return new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () => {
            givenUp.push(key);
            reject(new DOMException("given up", "AbortError"));
          });
          if (id.level > 0 || !holding) resolve(flat);
          else held.push({ key, release: () => resolve(flat) });
        });
      },
    },
  );
  const viewOf = (overrides: Partial<OrbitCamera>) => {
    const camera = { ...defaultViewOf(pyramid.extent), ...overrides };
    return {
      eye: cameraPosition(camera),
      viewProjection: viewProjection(camera, width / height),
      pixelsPerRadian: height / (2 * Math.tan(camera.fovY / 2)),
    };
  };
  const settle = async (overrides: Partial<OrbitCamera>) => {
    let picked = stream.frame(viewOf(overrides));
    for (let round = 0; picked.waiting > 0; round++) {
      if (round > 60) throw new Error("The view kept asking for tiles and never settled");
      await stream.idle();
      picked = stream.frame(viewOf(overrides));
    }
    return picked;
  };

  // At the first view until only held 1 m tiles are on their way.
  for (let i = 0, before = -1; i < 40 && before !== fetched.length; i++) {
    before = fetched.length;
    stream.frame(viewOf(first));
    await sleep(0);
  }
  const waitingAtFirst = held.map(({ key }) => key);

  const before = fetched.length;
  stream.frame(viewOf(second));
  const startedOnMove = fetched.slice(before);
  const givenUpOnMove = [...givenUp];
  await sleep(0);
  const failuresAfterMove = stream.failures();

  holding = false;
  for (const { release } of held) release();
  held = [];
  const atSecond = await settle(second);
  const back = await settle(first);
  return {
    onTheWay: waitingAtFirst,
    givenUp: givenUpOnMove,
    startedOnMove,
    failuresAfterMove,
    drawnAtSecond: atSecond.ids.map(tileKey),
    drawnBack: back.ids.map(tileKey),
    fetched,
    failures: stream.failures(),
    memoryTiles: back.memory.tiles,
    live: [...live],
  };
}

export interface PanOptions {
  /** Where tiles are fetched and decoded: on the page's thread, as before the workers, or in them. */
  loader: "page" | "worker";
  width: number;
  height: number;
  /** The cameras the pan starts and ends at. Left-out fields are the opening view's. */
  from: Partial<OrbitCamera>;
  to: Partial<OrbitCamera>;
  /** Frames the pan takes. The camera moves the same distance in each. */
  frames: number;
  /** Added to every tile's URL, so that no run is served from an earlier run's cache. */
  run: string;
  /** False leaves edge normals one-sided, as before they were mended. */
  mendEdges?: boolean;
}

/** What each frame of the pan took. */
export interface PanPass {
  /** Milliseconds from each frame's start to the next one's. */
  intervals: number[];
  /** Milliseconds the page's thread spent on tiles in each frame: decoding and uploading. */
  tileWork: number[];
  /** Milliseconds each frame spent choosing its tiles. */
  selectWork: number[];
  /** Tiles that arrived in each frame. */
  arrivals: number[];
}

export interface PanLog extends PanPass {
  /** Milliseconds on the page's thread for each tile: the FHT1 decode (page loader only) and the upload. */
  decode: number[];
  upload: number[];
  /** Milliseconds for each time a tile's edge normals were measured again across its edges. */
  mend: number[];
  /** Tiles asked for, tiles that had arrived when the pan ended, and tiles given up on the way. */
  fetched: number;
  arrived: number;
  givenUp: number;
}

/**
 * Pans a camera across a pyramid one frame of the browser at a time and
 * times it. Tiles go through the app's stream and are uploaded by the
 * app's renderer, but no frame is drawn: the software GPU of the test
 * browser would take longer over the triangles than everything measured
 * here. What is timed is the work streaming puts on the page's thread.
 */
export async function timePan(name: string, options: PanOptions): Promise<PanLog> {
  const real = await getPyramid(name);
  const pyramid: Pyramid = { ...real, url: (id) => `${real.url(id)}?run=${options.run}` };
  const renderer = await getRenderer(await getDevice());
  const decode: number[] = [];
  const upload: number[] = [];
  const mend: number[] = [];
  let work = 0;
  let arrived = 0;
  let fetched = 0;
  let givenUp = 0;
  const timed = <T>(into: number[], task: () => T): T => {
    const start = performance.now();
    const result = task();
    const took = performance.now() - start;
    into.push(took);
    work += took;
    return result;
  };
  const timedRenderer: TerrainRenderer = {
    render() {},
    createHorizonMap: renderer.createHorizonMap.bind(renderer),
    createTile(heightmap, tileOptions) {
      arrived++;
      // Timed for the first tile's sake: it builds the index buffer all tiles share.
      const tile = timed([], () => renderer.createTile(heightmap, tileOptions));
      // The upload is put off until a frame asks about the tile, and is timed there.
      const put = tile.upload.bind(tile);
      tile.upload = () => {
        if (tile.gpuBytes === 0) timed(upload, put);
      };
      // Measuring edge normals again, and writing them, is tile work too.
      const mendTile = tile.mendEdges.bind(tile);
      tile.mendEdges = (beside) => timed(mend, () => mendTile(beside));
      return tile;
    },
  };
  // The steps of the app's page loader, with the decode timed.
  const onPage: TileLoader = async (from, id, signal) => {
    const response = await fetch(from.url(id), { signal });
    const bytes = await unwrapTile(await response.arrayBuffer());
    return placeTile(
      from,
      id,
      timed(decode, () => decodeTile(bytes)),
    );
  };
  const inWorker = createDecodePool();
  const load = options.loader === "page" ? onPage : inWorker.load;
  const stream = createStreamedTerrain(pyramid, timedRenderer, () => {}, {
    easeMs: 0,
    mendEdges: options.mendEdges,
    load: (from, id, signal) => {
      fetched++;
      signal?.addEventListener("abort", () => givenUp++);
      return load(from, id, signal);
    },
  });

  const start = { ...defaultViewOf(pyramid.extent), ...options.from };
  const end = { ...start, ...options.to };
  const cameraAt = (t: number): OrbitCamera => ({
    ...start,
    target: start.target.map(
      (value, axis) => value + t * ((end.target[axis] as number) - value),
    ) as [number, number, number],
  });
  const viewOf = (camera: OrbitCamera) => ({
    eye: cameraPosition(camera),
    viewProjection: viewProjection(camera, options.width / options.height),
    pixelsPerRadian: options.height / (2 * Math.tan(camera.fovY / 2)),
  });
  const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

  const pass = async (): Promise<PanPass> => {
    const log: PanPass = { intervals: [], tileWork: [], selectWork: [], arrivals: [] };
    await nextFrame();
    let last = performance.now();
    for (let frame = 0; frame < options.frames; frame++) {
      work = 0;
      const arrivedBefore = arrived;
      const selectStart = performance.now();
      stream.frame(viewOf(cameraAt(frame / (options.frames - 1))));
      // Uploads happen inside the stream's frame now. They are tile work, not selection.
      log.selectWork.push(performance.now() - selectStart - work);
      await nextFrame();
      const now = performance.now();
      log.intervals.push(now - last);
      last = now;
      log.tileWork.push(work);
      log.arrivals.push(arrived - arrivedBefore);
    }
    return log;
  };

  return { ...(await pass()), decode, upload, mend, fetched, arrived, givenUp };
}

export interface LateSwapOptions {
  width: number;
  height: number;
  /** One camera for each frame, 60 frames a second. Left-out fields are the opening view's. */
  path: Partial<OrbitCamera>[];
  /** Milliseconds from asking for a tile to having it: the download and the decode. */
  delayMs: number;
  /**
   * True starts counting with no tile loaded, as when the page opens. False
   * lets the first view finish loading before anything is counted.
   */
  fromEmpty: boolean;
  /** How far beyond the screen's edge tiles are asked for. The app's when left out. */
  aheadMargin?: number;
  /**
   * False asks for tiles only where the camera is, as before issue 89.
   * Left out, they are asked for where it will be once they arrive, going
   * by its speed and by how long tiles have taken, as in the app.
   */
  lead?: boolean;
}

export interface LateSwapLog {
  /**
   * The distance of each finer tile's nearest point in the frame it went
   * on screen in place of a coarser one, in its own bands. Below
   * MORPH_START it showed samples of its own at once.
   */
  swaps: number[];
  /** The frame each of those went on screen in. Frames after the path's last are the camera at rest. */
  frames: number[];
  /**
   * The frames in which a coarser tile went back on screen over finer ones
   * although the camera was closer than the coarser one is fine enough
   * from: a finer tile the view newly needed was not loaded.
   */
  putBack: number[];
  fetched: number;
  givenUp: number;
}

const FRAME_MS = 1000 / 60;

/**
 * Moves a camera along a path through the app's stream with every tile
 * `delayMs` on its way, and notes how far away each finer tile was when it
 * replaced a coarser one. The tiles are the pyramid's own, decoded
 * beforehand, and the clock is counted, not real: no frame is drawn and
 * nothing waits, so a run gives the same numbers every time.
 */
export async function lateSwaps(name: string, options: LateSwapOptions): Promise<LateSwapLog> {
  const pyramid = await getPyramid(name);
  const all = new Map<string, Heightmap>();
  for (const { level, tiles } of pyramid.manifest.levels) {
    for (const [column, row] of tiles) {
      const id = { level, column, row };
      all.set(tileKey(id), await loadPyramidTile(pyramid, id));
    }
  }

  let now = 0;
  let fetched = 0;
  let givenUp = 0;
  const due: { at: number; deliver: () => void }[] = [];
  const stream = createStreamedTerrain(pyramid, countingRenderer(), () => {}, {
    easeMs: 0,
    aheadMargin: options.aheadMargin ?? undefined,
    now: () => now,
    tileMs: options.lead === false ? 0 : undefined,
    load: (_, id, signal) => {
      fetched++;
      signal?.addEventListener("abort", () => givenUp++);
      const heightmap = all.get(tileKey(id)) as Heightmap;
      // A copy, because the stream drops and fetches tiles as it likes.
      return new Promise((resolve) =>
        due.push({ at: now + options.delayMs, deliver: () => resolve({ ...heightmap }) }),
      );
    },
  });
  /** Hands over the tiles whose time has come, and lets the stream take them in. */
  const deliver = async () => {
    for (let i = due.length - 1; i >= 0; i--) {
      if ((due[i] as (typeof due)[number]).at > now) continue;
      due.splice(i, 1)[0]?.deliver();
    }
    for (let hop = 0; hop < 12; hop++) await Promise.resolve();
  };

  const swaps: number[] = [];
  const frames: number[] = [];
  const putBack: number[] = [];
  const top = Math.max(...pyramid.manifest.levels.map(({ level }) => level));
  let before = new Set<string>();
  const step = (frame: number, overrides: Partial<OrbitCamera>) => {
    const camera = { ...defaultViewOf(pyramid.extent), ...overrides };
    const view = selectionViewOf(camera, options.width, options.height);
    const picked = stream.frame(view);
    const drawn = new Set(picked.ids.map(tileKey));
    const fullDetail = fullDetailDistance(view.pixelsPerRadian);
    /** How far a tile's nearest point is, in its own bands. */
    const bandsOf = (id: TileId) => {
      const { west, north, side, spacing } = pyramid.footprint(id);
      const { minHeight, maxHeight } = all.get(tileKey(id)) as Heightmap;
      const outside = (low: number, high: number, at: number) => Math.max(low - at, 0, at - high);
      const distance = Math.hypot(
        outside(west, west + side, view.eye[0]),
        outside(north - side, north, view.eye[1]),
        outside(minHeight, maxHeight, view.eye[2]),
      );
      return distance / (spacing * fullDetail);
    };
    for (const id of picked.ids) {
      if (before.has(tileKey(id))) continue;
      // Finer in place of coarser: a tile above this one was on screen a frame ago.
      let above = id;
      let replaced = false;
      while (!replaced && above.level < top) {
        above = { level: above.level + 1, column: above.column >> 1, row: above.row >> 1 };
        replaced = before.has(tileKey(above));
      }
      if (replaced) {
        swaps.push(bandsOf(id));
        frames.push(frame);
        continue;
      }
      // Coarser in place of finer, closer than the coarser one is fine enough from.
      const under = (key: string) => {
        const [level, column, row] = key.split("/").map(Number) as [number, number, number];
        const up = id.level - level;
        return up > 0 && column >> up === id.column && row >> up === id.row;
      };
      if (bandsOf(id) < 1 && [...before].some(under)) putBack.push(frame);
    }
    before = drawn;
    return picked.waiting;
  };

  let frame = 0;
  if (!options.fromEmpty) {
    for (let waiting = 1; waiting > 0; now += FRAME_MS) {
      await deliver();
      waiting = step(0, options.path[0] ?? {});
    }
    swaps.length = frames.length = putBack.length = 0;
    fetched = givenUp = 0;
  }
  for (const camera of options.path) {
    await deliver();
    step(frame++, camera);
    now += FRAME_MS;
  }
  // The camera rests where the path ended until nothing more is on its way.
  const last = options.path.at(-1) ?? {};
  for (let waiting = 1; waiting > 0; now += FRAME_MS) {
    await deliver();
    waiting = step(frame++, last);
    if (frame > options.path.length + 6000) throw new Error("The last view never settled");
  }
  return { swaps, frames, putBack, fetched, givenUp };
}

/**
 * Tries the app's off-screen test on made-up boxes around made-up cameras.
 * `wrong` counts boxes it ruled out although a point of theirs is inside
 * the view, widened by `margin`: that would be a hole in the ground.
 * `ruledOut` counts the boxes ruled out, and `inView` the ones with a
 * point in view.
 *
 * With `led`, each camera is also given a made-up way it will move, up to
 * twice its distance long, and a box counts as in view if a point of it is
 * from any of nine places along that way.
 */
export function offScreenTrial(
  count: number,
  margin: number,
  width: number,
  height: number,
  led = false,
) {
  // A small generator with a fixed seed, so every run tries the same boxes.
  let seed = 12345;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const between = (low: number, high: number) => low + (high - low) * random();
  let wrong = 0;
  let ruledOut = 0;
  let inView = 0;
  for (let trial = 0; trial < count; trial++) {
    const camera: OrbitCamera = {
      ...createOrbitCamera(),
      target: [between(-2000, 2000), between(-2000, 2000), between(2000, 3200)],
      distance: 10 ** between(2, 4),
      azimuth: between(0, 2 * Math.PI),
      elevation: between(2, 88) * (Math.PI / 180),
    };
    const view = selectionViewOf(camera, width, height);
    // Without a way nothing is drawn for it, so the boxes are the ones tried before.
    const way = led ? 2 * camera.distance * random() : 0;
    const heading = led ? between(0, 2 * Math.PI) : 0;
    const climb = led ? between(-0.5, 0.5) : 0;
    const lead = [
      way * Math.cos(climb) * Math.cos(heading),
      way * Math.cos(climb) * Math.sin(heading),
      way * Math.sin(climb),
    ] as const;
    const isOff = led ? offScreenTest(view, margin, lead) : offScreenTest(view, margin);
    const places = led ? 8 : 0;
    const matrix = view.viewProjection as unknown as number[];
    // A tile's box: a square on the map, as high as its ground goes.
    const side = 2 ** Math.floor(between(8, 14));
    const reach = 2 * camera.distance + side;
    const west = camera.target[0] + between(-reach, reach);
    const south = camera.target[1] + between(-reach, reach);
    const floor = between(1400, 3000);
    const box = {
      low: [west, south, floor] as const,
      high: [west + side, south + side, floor + between(1, 800)] as const,
    };
    let seen = false;
    const steps = 12;
    for (let place = 0; place <= places && !seen; place++) {
      // Seen from a camera that has moved, a point is where it would be had it moved the other way.
      const moved = places > 0 ? place / places : 0;
      for (let spot = 0; spot < (steps + 1) * (steps + 1) * 3 && !seen; spot++) {
        const i = spot % (steps + 1);
        const j = Math.floor(spot / (steps + 1)) % (steps + 1);
        const k = Math.floor(spot / ((steps + 1) * (steps + 1)));
        {
          const x = box.low[0] + (side * i) / steps - lead[0] * moved;
          const y = box.low[1] + (side * j) / steps - lead[1] * moved;
          const z = box.low[2] + ((box.high[2] - box.low[2]) * k) / 2 - lead[2] * moved;
          const at = (row: number) =>
            (matrix[row] as number) * x +
            (matrix[4 + row] as number) * y +
            (matrix[8 + row] as number) * z +
            (matrix[12 + row] as number);
          const edge = at(3) * (1 + margin);
          seen = edge > 0 && Math.abs(at(0)) < edge && Math.abs(at(1)) < edge;
        }
      }
    }
    const off = isOff(box);
    if (seen) inView++;
    if (off) ruledOut++;
    if (seen && off) wrong++;
  }
  return { wrong, ruledOut, inView };
}

export interface LedSelection {
  /** The tiles drawn from where the camera is, asked with the lead and without. */
  drawn: string[];
  drawnUnled: string[];
  /** The tiles drawn once the camera has moved by the lead. */
  drawnThere: string[];
  /** Of those, the ones selection did not ask about from where the camera is, with the lead and without. */
  unasked: string[];
  unaskedUnled: string[];
}

/**
 * Picks the tiles for one view of a pyramid that is loaded whole, with a
 * `lead` (how far the camera is expected to move) and without, and for the
 * view the camera has once it has moved that far.
 */
export async function ledSelection(
  name: string,
  overrides: Partial<OrbitCamera>,
  lead: [number, number, number],
  width: number,
  height: number,
): Promise<LedSelection> {
  const pyramid = await getPyramid(name);
  const ranges = new Map<string, readonly [number, number]>();
  for (const { level, tiles } of pyramid.manifest.levels) {
    for (const [column, row] of tiles) {
      const id = { level, column, row };
      const { minHeight, maxHeight } = await loadPyramidTile(pyramid, id);
      ranges.set(tileKey(id), [minHeight, maxHeight]);
    }
  }
  const camera = { ...defaultViewOf(pyramid.extent), ...overrides };
  const [x, y, z] = camera.target;
  const there = {
    ...camera,
    target: [x + lead[0], y + lead[1], z + lead[2]] as typeof camera.target,
  };
  const select = (from: OrbitCamera, by?: [number, number, number]) => {
    const asked = new Set<string>();
    const { draw } = selectTiles(
      pyramid,
      selectionViewOf(from, width, height),
      (id) => {
        asked.add(tileKey(id));
        return ranges.get(tileKey(id));
      },
      undefined,
      by,
    );
    return { drawn: draw.map(tileKey), asked };
  };
  const led = select(camera, lead);
  const unled = select(camera);
  const drawnThere = select(there).drawn;
  return {
    drawn: led.drawn,
    drawnUnled: unled.drawn,
    drawnThere,
    unasked: drawnThere.filter((key) => !led.asked.has(key)),
    unaskedUnled: drawnThere.filter((key) => !unled.asked.has(key)),
  };
}

export interface FetchOrder {
  /** Every tile asked for, in the order it was started, with the number of the frame whose list it was started from. */
  started: { key: string; frame: number }[];
  /** The tiles on screen once nothing more was on its way. */
  drawn: string[];
  /** How many tiles the last frame used. */
  inUse: number;
}

/**
 * Lets one view load from nothing through the app's stream, with tiles
 * asked for `aheadMargin` beyond the screen's edge (the app's own margin
 * when left out), and notes the order the tiles were started in. Nothing
 * is drawn.
 */
export async function fetchOrder(
  name: string,
  overrides: Partial<OrbitCamera>,
  width: number,
  height: number,
  aheadMargin?: number | null,
): Promise<FetchOrder> {
  const pyramid = await getPyramid(name);
  const camera = { ...defaultViewOf(pyramid.extent), ...overrides };
  const view = selectionViewOf(camera, width, height);
  const started: FetchOrder["started"] = [];
  let frame = 0;
  const stream = createStreamedTerrain(pyramid, countingRenderer(), () => {}, {
    easeMs: 0,
    // Left out, it reaches here as null.
    aheadMargin: aheadMargin ?? undefined,
    tileMs: 0,
    load: (from, id) => {
      started.push({ key: tileKey(id), frame });
      return loadPyramidTile(from, id);
    },
  });
  // A tile started while the stream waits is from the list of the frame before.
  let picked = stream.frame(view);
  while (picked.waiting > 0) {
    if (frame > 60) throw new Error("The view kept asking for tiles and never settled");
    await stream.idle();
    frame++;
    picked = stream.frame(view);
  }
  return { started, drawn: picked.ids.map(tileKey), inUse: picked.memory.inUse };
}

// The camera.

/** A camera after the app's `pan` by a drag of (dx, dy) pixels in a view `viewHeight` pixels high. */
export function panned(camera: OrbitCamera, dx: number, dy: number, viewHeight: number) {
  const moved = { ...camera, target: [...camera.target] as OrbitCamera["target"] };
  pan(moved, dx, dy, viewHeight);
  return moved;
}

/** One step of input for `driveControls`. */
export type ControlStep =
  | {
      type: "pointerdown" | "pointermove" | "pointerup";
      id: number;
      x: number;
      y: number;
      button?: number;
      shift?: boolean;
    }
  | { type: "wheel"; deltaY: number }
  | { type: "key"; key: string; onSlider?: boolean };

/**
 * Attaches the app's camera controls to a canvas 600 by 400 pixels, plays
 * the steps as input events, and returns the camera they leave and how
 * many times a redraw was asked for.
 */
export function driveControls(start: OrbitCamera, steps: ControlStep[]) {
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "position: fixed; left: 0; top: 0; width: 600px; height: 400px";
  const slider = document.createElement("input");
  slider.type = "range";
  document.body.append(canvas, slider);
  const camera = { ...start, target: [...start.target] as OrbitCamera["target"] };
  let changes = 0;
  const detach = attachOrbitControls(canvas, camera, () => changes++);
  let menuBlocked = false;

  for (const step of steps) {
    if (step.type === "wheel") {
      canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: step.deltaY, cancelable: true }));
    } else if (step.type === "key") {
      const target = step.onSlider ? slider : window;
      target.dispatchEvent(new KeyboardEvent("keydown", { key: step.key, bubbles: true }));
    } else {
      canvas.dispatchEvent(
        new PointerEvent(step.type, {
          pointerId: step.id,
          clientX: step.x,
          clientY: step.y,
          button: step.button ?? 0,
          shiftKey: step.shift ?? false,
          bubbles: true,
        }),
      );
    }
  }
  const menu = new MouseEvent("contextmenu", { cancelable: true });
  canvas.dispatchEvent(menu);
  menuBlocked = menu.defaultPrevented;

  detach();
  canvas.remove();
  slider.remove();
  return { camera, changes, menuBlocked };
}

/**
 * The app's `settleOnGround` for a camera over the pyramid, using the
 * ground of the tiles the latest pyramid frame left loaded. Returns the
 * camera, where it ends up, and the ground height under its target and
 * under the camera itself.
 */
export async function settled(name: string, start: OrbitCamera) {
  const pyramid = await getPyramid(name);
  const stream = lastStream;
  if (!stream) throw new Error("Draw a pyramid frame first, so that tiles are loaded");
  const camera = { ...start, target: [...start.target] as OrbitCamera["target"] };
  const ground = (x: number, y: number) => stream.heightAt(x, y);
  settleOnGround(camera, pyramid.bounds, ground);
  const eye = cameraPosition(camera);
  return {
    camera,
    eye,
    groundAtTarget: ground(camera.target[0], camera.target[1]) ?? null,
    groundAtEye: ground(eye[0], eye[1]) ?? null,
  };
}

/** The view-projection matrix the app builds for a camera, column-major. */
export function matrixOf(camera: OrbitCamera, aspect: number): number[] {
  return Array.from(viewProjection(camera, aspect));
}

/**
 * Milliseconds to measure all four edges of a tile again at every level,
 * with neighbors of its own level on every side: the first time in this
 * page, when the code has not been compiled yet, and on average over
 * `times` more. The page's clock ticks in tenths of a millisecond, so
 * only the average of many says anything about a tenth.
 */
export async function timeMend(name: string, id: TileId, times: number) {
  const pyramid = await getPyramid(name);
  const own = await loadPyramidTile(pyramid, id);
  const beside = await Promise.all(
    [
      [0, -1],
      [1, 0],
      [0, 1],
      [-1, 0],
    ].map(([east, south]) =>
      loadPyramidTile(pyramid, {
        level: id.level,
        column: id.column + (east as number),
        row: id.row + (south as number),
      }),
    ),
  );
  const unmended = EDGES.map(() => UNMENDED);
  const took: number[] = [];
  let texels = 0;
  for (let i = 0; i <= times; i++) {
    const start = performance.now();
    const { strips } = mendEdges(own, beside, unmended);
    took.push(performance.now() - start);
    texels = strips.reduce((sum, { width, height }) => sum + width * height, 0);
  }
  const later = took.slice(1);
  return {
    first: took[0],
    mean: later.reduce((a, b) => a + b, 0) / later.length,
    /** Normals worked out in one go: every edge sample of every level. */
    texels,
  };
}

/** Where the made-up conditions of the tests are served from. See test/fixtures/conditions/make.py. */
const CONDITIONS_FIXTURE = "/test/fixtures/conditions/";

/**
 * Reads the made-up conditions the way the page reads the real ones: the
 * index, then every snow depth grid it lists. Returns each snapshot with
 * its grid, its time as a reader sees it and the days missing before it.
 */
export async function conditionsFixture() {
  const snapshots = snapshotsOf(await loadIndex(CONDITIONS_FIXTURE), "snow-depth");
  return Promise.all(
    snapshots.map(async (snapshot, at) => {
      const grid = await fetchGrid(gridUrl(CONDITIONS_FIXTURE, snapshot));
      return {
        snapshot,
        shown: mountainTime(snapshot.for),
        missingBefore: daysMissingBefore(snapshots, at),
        grid: { ...grid, stored: Array.from(grid.stored) },
        place: placeInWorld(grid, { easting: 442_000, northing: 4_526_500 }),
      };
    }),
  );
}

/**
 * The made-up wind, read the way the page reads the real one: each hour
 * the index lists with the three grids of its file, its time as a reader
 * sees it and the hours missing before it.
 */
export async function windFixture() {
  const snapshots = snapshotsOf(await loadIndex(CONDITIONS_FIXTURE), "wind");
  return Promise.all(
    snapshots.map(async (snapshot, at) => {
      const grids = await fetchGrids(gridUrl(CONDITIONS_FIXTURE, snapshot));
      return {
        snapshot,
        shown: mountainTime(snapshot.for),
        missingBefore: missingBefore(snapshots, at, HOURLY),
        grids: grids.map((grid) => ({ ...grid, stored: Array.from(grid.stored) })),
      };
    }),
  );
}

/** What decoding `bytes` as a file of one or several grids throws, or how many grids it holds. */
export function gridsError(bytes: number[]): string | number {
  try {
    return decodeGrids(new Uint8Array(bytes)).length;
  } catch (error) {
    return String(error);
  }
}

/** What reading the index under `base` throws, or null if it reads. */
export async function conditionsIndexError(base: string): Promise<string | null> {
  try {
    await loadIndex(base);
    return null;
  } catch (error) {
    return String(error);
  }
}

/** What decoding `bytes` as a conditions grid throws, or null if it decodes. */
export function gridError(bytes: number[]): string | null {
  try {
    decodeGrid(new Uint8Array(bytes));
    return null;
  } catch (error) {
    return String(error);
  }
}

/** What placing a grid of these counts in the world throws, or null if it has the box's shape. */
export function placeError(columns: number, rows: number): string | null {
  try {
    placeInWorld({ columns, rows }, { easting: 0, northing: 0 });
    return null;
  } catch (error) {
    return String(error);
  }
}

/**
 * Asks a grid cache that keeps `keep` grids for `asks`, one after another,
 * with a fetcher that fails for the addresses in `failing`. Returns the
 * addresses that were really fetched, in order, and what each ask got.
 */
export async function gridCacheTrial(keep: number, asks: string[], failing: string[] = []) {
  const fetched: string[] = [];
  const cache = createGridCache(keep, async (url) => {
    fetched.push(url);
    if (failing.includes(url)) throw new Error(`${url} is not there`);
    return { columns: 2, rows: 2, stored: new Uint16Array(4), least: 0, most: 0, missing: 0 };
  });
  const got: boolean[] = [];
  for (const url of asks) {
    got.push(
      await cache.get(url).then(
        () => true,
        () => false,
      ),
    );
  }
  return { fetched, got, held: cache.size };
}

/** A grid for the whole box as a test gives it: `null` for a sample with no value. */
export interface ProbeBoxGrid {
  columns: number;
  rows: number;
  values: (number | null)[];
  west: number;
  north: number;
  spacing: number;
}

/**
 * Draws one frame of `source` with the snow depth layer on and given
 * `grid`, or given no grid at all with `null`. The grid is taken away
 * again, so every other frame of the tests has none.
 */
export async function renderSnow(
  grid: ProbeBoxGrid | null,
  width: number,
  height: number,
  source: ProbeSource = SYNTHETIC,
  layerStrengths: Record<string, number> = { snow_depth: 1 },
): Promise<ProbeFrame & { gridBytes: number }> {
  const renderer = await getRenderer(await getDevice());
  if (grid) {
    renderer.setGrid("snow_depth", {
      ...grid,
      stored: [Uint16Array.from(grid.values, (value) => value ?? 0xffff)],
    });
  }
  try {
    const gridBytes = renderer.gridBytes;
    return { ...(await renderFrame({}, width, height, source, {}, layerStrengths)), gridBytes };
  } finally {
    renderer.setGrid("snow_depth", undefined);
  }
}

/** A wind for the whole box as a test gives it: each of its numbers as a grid of its own. */
export interface ProbeWindGrid extends Omit<ProbeBoxGrid, "values"> {
  /** The part to the east and the part to the north, as stored, and any more numbers after them. */
  parts: (number | null)[][];
}

/**
 * Draws one frame of `source` with the wind layer on and given `grid`,
 * or given no grid at all with `null`. The grid is taken away again.
 */
export async function renderWind(
  grid: ProbeWindGrid | null,
  width: number,
  height: number,
  source: ProbeSource = SYNTHETIC,
  layerStrengths: Record<string, number> = { wind: 1 },
): Promise<ProbeFrame & { gridBytes: number }> {
  const renderer = await getRenderer(await getDevice());
  if (grid) {
    renderer.setGrid("wind", {
      ...grid,
      stored: grid.parts.map((part) => Uint16Array.from(part, (value) => value ?? 0xffff)),
    });
  }
  try {
    const gridBytes = renderer.gridBytes;
    return { ...(await renderFrame({}, width, height, source, {}, layerStrengths)), gridBytes };
  } finally {
    renderer.setGrid("wind", undefined);
  }
}

/**
 * What giving a layer a grid of 2 by 2 throws, or null if it is taken:
 * `numbers` at each sample, each given as an array of `samples`.
 */
export async function setGridError(
  id: string,
  samples: number,
  numbers = 1,
): Promise<string | null> {
  const renderer = await getRenderer(await getDevice());
  try {
    renderer.setGrid(id, {
      columns: 2,
      rows: 2,
      stored: Array.from({ length: numbers }, () => new Uint16Array(samples)),
      west: 0,
      north: 0,
      spacing: 1,
    });
    renderer.setGrid(id, undefined);
    return null;
  } catch (error) {
    return String(error);
  }
}

/** What the time slider shows, and the snapshot the page was last told to show. */
interface ProbeTimeSlider {
  value: string;
  max: string;
  disabled: boolean;
  text: string;
  spoken: string | null;
  note: string;
  noteShown: boolean;
  picked: string;
  picks: number;
}

/**
 * Takes the time panel out of the app's own index.html, attaches the
 * app's slider to it over the made-up conditions, or over only their
 * first `count` snapshots, and moves it to each of `stops` the way a
 * person would. Returns what it shows before the first move and after
 * each. A stop of "trouble" is not a move: the page says the snapshot
 * could not be loaded.
 */
export async function moveTimeSlider(stops: (number | "trouble")[], count?: number, wind = false) {
  const html = await (await fetch("/index.html")).text();
  const id = wind ? "#wind-time" : "#time";
  const panel = new DOMParser().parseFromString(html, "text/html").querySelector(id);
  if (!(panel instanceof HTMLElement)) throw new Error(`index.html has no ${id} panel`);
  const hiddenInPage = panel.hidden;
  const sheet = document.createElement("link");
  sheet.rel = "stylesheet";
  sheet.href = "/src/style.css";
  await new Promise((resolve, reject) => {
    sheet.addEventListener("load", resolve);
    sheet.addEventListener("error", () => reject(new Error("style.css did not load")));
    document.head.append(sheet);
  });
  document.body.append(document.adoptNode(panel));
  panel.hidden = false;

  const all = snapshotsOf(await loadIndex(CONDITIONS_FIXTURE), wind ? "wind" : "snow-depth");
  let picked = "";
  let picks = 0;
  const controls = attachTimeControls(
    panel,
    all.slice(0, count ?? undefined),
    (snapshot) => {
      picked = snapshot.for;
      picks++;
    },
    wind ? HOURLY : DAILY,
  );
  const slider = panel.querySelector<HTMLInputElement>("input");
  const note = panel.querySelector<HTMLElement>("p");
  if (!controls || !slider || !note) throw new Error("the time slider was not attached");
  const read = (): ProbeTimeSlider => ({
    value: slider.value,
    max: slider.max,
    disabled: slider.disabled,
    text: panel.querySelector<HTMLOutputElement>("output")?.value ?? "",
    spoken: slider.getAttribute("aria-valuetext"),
    note: note.textContent ?? "",
    noteShown: getComputedStyle(note).display !== "none",
    picked,
    picks,
  });
  const states = [read()];
  for (const stop of stops) {
    if (stop === "trouble") controls.setTrouble("This snapshot could not be loaded.");
    else {
      slider.value = String(stop);
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    }
    states.push(read());
  }
  panel.remove();
  sheet.remove();
  return { hiddenInPage, states, current: controls.current.for };
}

/**
 * The app's sun at each of `moments` (milliseconds since 1970): seen from
 * `place` against true north, and for the whole box against the grid's north
 * with the vector the shader would get. Angles in radians.
 */
export function sunsAt(moments: number[], place: Place = BOX_MIDDLE) {
  return moments.map((ms) => {
    const overBox = sunOverBox(ms);
    return {
      seen: sunAt(ms, place),
      overBox,
      direction: sunDirection(overBox),
      declination: declination(ms),
      equationOfTime: equationOfTime(ms),
    };
  });
}

/** The app's sunrise, solar noon and sunset at `place` for each [year, month, day]. */
export function sunTimesFor(dates: [number, number, number][], place: Place) {
  return dates.map(([year, month, day]) => sunTimes(year, month, day, place));
}

/**
 * What the app holds about the box for the sun: its middle, the turn of the
 * grid there and at each of `places`, and the lift by the air at each of
 * `heights`. Angles in radians.
 */
export function solarFacts(heights: number[] = [], places: Place[] = []) {
  return {
    middle: BOX_MIDDLE,
    box: BOX,
    convergence: gridConvergence(BOX_MIDDLE),
    convergenceAt: places.map((place) => gridConvergence(place)),
    refraction: heights.map(refraction),
  };
}

// Cast shadows (ADR 015).

/** Where the horizon files kept with the tests are: the first bake's, for the tiles of the Alta test area. */
const HORIZON_FIXTURES = "/test/fixtures/horizons/wasatch-2-1/";

/**
 * The horizon files kept with the tests, as the source of a pyramid's
 * shadows. They were walked over the whole range's terrain, whose tiles
 * have the addresses the test area's have.
 */
function fixtureHorizons(pyramid: Pyramid): HorizonSource {
  let source = fixtureSources.get(pyramid);
  if (!source) {
    source = {
      firstLevel: 2,
      topLevel: Math.max(...pyramid.manifest.levels.map(({ level }) => level)),
      has: (id) => id.level >= 2 && pyramid.has(id),
      url: (id) => `${HORIZON_FIXTURES}${tileKey(id)}.bin`,
    };
    fixtureSources.set(pyramid, source);
  }
  return source;
}
const fixtureSources = new WeakMap<Pyramid, HorizonSource>();

/** Skylines as a test can read them: the stored bytes as base64. */
function skylinesForTest(skylines: Skylines) {
  return {
    ...skylines,
    stored: toBase64(skylines.stored),
    texels: toBase64(horizonTexels(skylines)),
    gpuBytes: horizonBytes(skylines.places, skylines.directions),
    unreadable: unreadable(skylines) ?? null,
  };
}

/** What the app's reader makes of a horizon file's bytes, or the message it refuses them with. */
export function skylinesOf(bytes: number[]) {
  try {
    return skylinesForTest(decodeSkylines(new Uint8Array(bytes)));
  } catch (error) {
    return String(error);
  }
}

/** A horizon file kept with the tests, "level/column/row", as the app fetches and reads it, and how long reading took. */
export async function fixtureSkylines(key: string) {
  const url = `${HORIZON_FIXTURES}${key}.bin`;
  const skylines = await fetchSkylines(url);
  // Read again from bytes already here, to time the reading alone.
  const bytes = await unwrapTile(await (await fetch(url)).arrayBuffer());
  const times: number[] = [];
  for (let run = 0; run < 5; run++) {
    const start = performance.now();
    horizonTexels(decodeSkylines(bytes));
    times.push(performance.now() - start);
  }
  return { ...skylinesForTest(skylines), fileBytes: bytes.byteLength, readMs: Math.min(...times) };
}

/** Which map a tile reads and which part of it, as the app works it out. */
export function mapParts(ids: TileId[], firstLevel: number) {
  return ids.map((id) => {
    const map = mapTileOf(id, firstLevel);
    return { map: tileKey(map), part: [...partOf(id, map)] };
  });
}

/** What the app makes of a horizon manifest for a terrain: the addresses it gives, or the message it refuses with. */
export function horizonSource(
  manifest: HorizonManifest,
  terrainManifest: PyramidManifest,
  ids: TileId[],
) {
  try {
    const source = horizonSourceOf(manifest, "horizons/", createPyramid(terrainManifest, "t/"));
    return {
      firstLevel: source.firstLevel,
      topLevel: source.topLevel,
      has: ids.map((id) => source.has(id)),
      urls: ids.map((id) => source.url(id)),
    };
  } catch (error) {
    return String(error);
  }
}

/**
 * The app's sun for a moment at each point of the map grid (easting,
 * northing), with its bearing from the grid's north there, and the
 * latitude and longitude the app took the point to be at.
 */
export function sunsOnGrid(moment: number, points: [number, number][]) {
  return points.map(([easting, northing]) => {
    const place = placeOnGrid(easting, northing);
    return { place, sun: sunOnGrid(moment, place) };
  });
}

export interface ShadowedShot {
  /** The sun that lights the frame and casts its shadows: radians, bearing from the grid's north. */
  sun: Sun;
  /** A made-up horizon map for the test hills: places a side, and a byte for each direction at each place, a direction at a time. */
  places: number;
  stored: number[];
  /** The part of the map the hills read. All of it when left out. */
  part?: [number, number, number];
  /** False gives the tile the map and draws the frame with no shadows cast. */
  cast?: boolean;
  /** False draws with shadows cast and gives the tile no map. */
  mapped?: boolean;
}

/**
 * Draws the test hills with a made-up horizon map, as the app draws a
 * tile with a real one.
 */
export async function renderShadowed(
  overrides: Partial<OrbitCamera>,
  width: number,
  height: number,
  shadowed: ShadowedShot,
): Promise<ProbeFrame & { mapBytes: number }> {
  const scene = await getScene(SYNTHETIC);
  let mapBytes = 0;
  const made: { destroy(): void }[] = [];
  const frame = await capture(
    {
      camera: { ...scene.camera, ...overrides },
      sun: shadowed.sun,
      width,
      height,
      shadow: shadowed.cast === false ? undefined : shadowed.sun,
    },
    async (renderer) => {
      const tile = renderer.createTile(scene.heightmap);
      const map = renderer.createHorizonMap({
        places: shadowed.places,
        directions: HORIZON_DIRECTIONS,
        firstBearing: HORIZON_FIRST_BEARING,
        bearingStep: HORIZON_BEARING_STEP,
        angleStep: HORIZON_DEGREES / 255,
        stored: new Uint8Array(shadowed.stored),
      });
      mapBytes = map.bytes;
      if (shadowed.mapped !== false) tile.shadeFrom(map, shadowed.part as HorizonPart | undefined);
      made.push(tile, map);
      return [tile];
    },
  );
  for (const each of made) each.destroy();
  return { ...frame, mapBytes };
}

/** The message the app's renderer refuses a horizon map with, or null if it takes it. */
export async function horizonMapError(skylines: Omit<Skylines, "stored">): Promise<string | null> {
  const renderer = await getRenderer(await getDevice());
  const { places, directions } = skylines;
  try {
    renderer
      .createHorizonMap({ ...skylines, stored: new Uint8Array(places * places * directions) })
      .destroy();
    return null;
  } catch (error) {
    return String(error);
  }
}
