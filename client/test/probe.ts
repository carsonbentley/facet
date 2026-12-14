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
import { createSyntheticHeightmap, type Heightmap } from "../src/terrain/heightmap";
import { createTerrainRenderer } from "../src/terrain/renderer";

export interface ProbeFrame {
  width: number;
  height: number;
  /** The matrix the frame was drawn with, column-major, as the shader sees it. */
  viewProjection: number[];
  /** Its inverse, for turning a pixel back into a ray. */
  inverseViewProjection: number[];
  /** The camera position in world meters. */
  eye: number[];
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
}

const COLOR_FORMAT: GPUTextureFormat = "rgba8unorm";
const BYTES_PER_PIXEL = 4;
/** WebGPU requires rows in a texture-to-buffer copy to be padded to this. */
const ROW_ALIGNMENT = 256;

const heightmap = createSyntheticHeightmap();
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

/** The terrain every probe frame draws. */
export function terrain(): ProbeTerrain {
  return { ...heightmap, heights: toBase64(new Uint8Array(heightmap.heights.buffer)) };
}

/** Draws one frame with the default camera, changed by `overrides`. */
export async function renderFrame(
  overrides: Partial<OrbitCamera>,
  width: number,
  height: number,
): Promise<ProbeFrame> {
  const device = await getDevice();
  const errors: string[] = [];
  const onUncaptured = (event: GPUUncapturedErrorEvent) => errors.push(event.error.message);
  device.addEventListener("uncapturederror", onUncaptured);
  device.pushErrorScope("validation");

  const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
  const size = [width, height];
  const color = device.createTexture({ label: "probe color", size, format: COLOR_FORMAT, usage });
  const depth = device.createTexture({ label: "probe depth", size, format: DEPTH_FORMAT, usage });

  const camera: OrbitCamera = { ...createOrbitCamera(), ...overrides };
  const matrix = viewProjection(camera, width / height);
  const renderer = createTerrainRenderer(device, COLOR_FORMAT, heightmap);
  renderer.render({ color: color.createView(), depth: depth.createView() }, matrix);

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
    rgba: toBase64(colorBytes),
    depth: toBase64(depthBytes),
    errors,
  };
}
