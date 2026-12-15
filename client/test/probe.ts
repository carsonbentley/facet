// Runs inside headless Chrome for the render test. It drives the real camera
// and renderer, but draws into plain textures instead of the canvas so the
// color and depth of every pixel can be copied back and returned to the test.

import { mat4 } from "wgpu-matrix";
import {
  cameraPosition,
  createOrbitCamera,
  viewProjection,
  type OrbitCamera,
} from "../src/camera/orbit";
import { DEPTH_FORMAT } from "../src/gpu/targets";
import { attachSunControls } from "../src/lighting/controls";
import { createDefaultSun, sunDirection, type Sun } from "../src/lighting/sun";
import { createSyntheticHeightmap, type Heightmap } from "../src/terrain/heightmap";
import { createTerrainRenderer, type TerrainRenderer } from "../src/terrain/renderer";
import { loadTile } from "../src/terrain/tile";
import { defaultViewOf } from "../src/terrain/view";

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
  /** The color image as RGBA bytes, top row first, base64 encoded. */
  rgba: string;
  /** The depth buffer as little-endian 32-bit floats, top row first, base64 encoded. */
  depth: string;
  /** Every WebGPU error raised while creating the renderer or drawing. */
  errors: string[];
}

/** The heightmap that was drawn, with the heights base64 encoded. */
export interface ProbeTerrain extends Omit<Heightmap, "heights"> {
  heights: string;
  /** For a real tile: the map coordinates of the local world origin. */
  origin?: { easting: number; northing: number };
}

/**
 * What to draw: "synthetic" for the made-up hills, or the name of a tile
 * folder under public/tiles, which is loaded the way the app loads it.
 */
export type ProbeSource = string;

interface Scene {
  heightmap: Heightmap;
  origin?: { easting: number; northing: number };
  /** The camera a frame starts from before the test's changes are applied. */
  camera: OrbitCamera;
}

const COLOR_FORMAT: GPUTextureFormat = "rgba8unorm";
const BYTES_PER_PIXEL = 4;
/** WebGPU requires rows in a texture-to-buffer copy to be padded to this. */
const ROW_ALIGNMENT = 256;

const SYNTHETIC: ProbeSource = "synthetic";
const scenes = new Map<ProbeSource, Promise<Scene>>();
const renderers = new Map<ProbeSource, TerrainRenderer>();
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
  const tile = await loadTile(`/tiles/${source}/`);
  return { ...tile, camera: defaultViewOf(tile.heightmap) };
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
  const { heightmap, origin } = await getScene(source);
  return { ...heightmap, origin, heights: toBase64(new Uint8Array(heightmap.heights.buffer)) };
}

/** The message loading a tile fails with, or null if it loads. */
export async function tileError(baseUrl: string): Promise<string | null> {
  try {
    await loadTile(baseUrl);
    return null;
  } catch (error) {
    return String(error);
  }
}

/** What the sun sliders show and hold after both are moved. */
export interface ProbeSunControls {
  panelHidden: boolean;
  azimuth: number;
  elevation: number;
  azimuthText: string;
  elevationText: string;
  changes: number;
}

/**
 * Takes the sun panel out of the app's own index.html, attaches the app's
 * controls to it, and moves both sliders the way a person would.
 */
export async function moveSunSliders(
  azimuthDegrees: number,
  elevationDegrees: number,
): Promise<ProbeSunControls> {
  const html = await (await fetch("/index.html")).text();
  const panel = new DOMParser().parseFromString(html, "text/html").querySelector("#sun");
  if (!(panel instanceof HTMLElement)) throw new Error("index.html has no #sun panel");
  document.body.append(document.adoptNode(panel));

  const sun = createDefaultSun();
  let changes = 0;
  attachSunControls(panel, sun, () => changes++);
  const move = (id: string, value: number) => {
    const slider = panel.querySelector<HTMLInputElement>(id);
    if (!slider) throw new Error(`The sun panel has no ${id}`);
    slider.value = String(value);
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  };
  move("#sun-azimuth", azimuthDegrees);
  move("#sun-elevation", elevationDegrees);

  const text = (id: string) => panel.querySelector<HTMLOutputElement>(id)?.value ?? "";
  const result = {
    panelHidden: panel.hidden !== false,
    ...sun,
    azimuthText: text("#sun-azimuth-text"),
    elevationText: text("#sun-elevation-text"),
    changes,
  };
  panel.remove();
  return result;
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
): Promise<ProbeFrame> {
  const device = await getDevice();
  const scene = await getScene(source);
  const errors: string[] = [];
  const onUncaptured = (event: GPUUncapturedErrorEvent) => errors.push(event.error.message);
  device.addEventListener("uncapturederror", onUncaptured);
  device.pushErrorScope("validation");

  const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
  const size = [width, height];
  const color = device.createTexture({ label: "probe color", size, format: COLOR_FORMAT, usage });
  const depth = device.createTexture({ label: "probe depth", size, format: DEPTH_FORMAT, usage });

  const camera: OrbitCamera = { ...scene.camera, ...overrides };
  const matrix = viewProjection(camera, width / height);
  const towardSun = sunDirection({ ...createDefaultSun(), ...sunOverrides });
  // One renderer per terrain. The first frame of each still creates it
  // inside the error scope above, so a creation error is reported.
  let renderer = renderers.get(source);
  if (!renderer) {
    renderer = createTerrainRenderer(device, COLOR_FORMAT, scene.heightmap);
    renderers.set(source, renderer);
  }
  renderer.render(
    { color: color.createView(), depth: depth.createView() },
    { viewProjection: matrix, sunDirection: towardSun },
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
    eye: cameraPosition(camera),
    sunDirection: Array.from(towardSun),
    rgba: toBase64(colorBytes),
    depth: toBase64(depthBytes),
    errors,
  };
}
