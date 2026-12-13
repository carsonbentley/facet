// Runs inside headless Chrome for the render test. It drives the real camera
// and renderer, but draws into a plain texture instead of the canvas so the
// pixels can be copied back and returned to the test.

import { createOrbitCamera, viewProjection, type OrbitCamera } from "../src/camera/orbit";
import { createTriangleRenderer } from "../src/triangle";

export interface ProbeFrame {
  width: number;
  height: number;
  /** The matrix the frame was drawn with, column-major, as the shader sees it. */
  viewProjection: number[];
  /** The frame as RGBA bytes, top row first, base64 encoded. */
  rgba: string;
  /** Every WebGPU error raised while creating the renderer or drawing. */
  errors: string[];
}

const FORMAT: GPUTextureFormat = "rgba8unorm";
const BYTES_PER_PIXEL = 4;
/** WebGPU requires rows in a texture-to-buffer copy to be padded to this. */
const ROW_ALIGNMENT = 256;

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

  const texture = device.createTexture({
    label: "probe target",
    size: [width, height],
    format: FORMAT,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });

  const camera: OrbitCamera = { ...createOrbitCamera(), ...overrides };
  const matrix = viewProjection(camera, width / height);
  const renderer = createTriangleRenderer(device, { getCurrentTexture: () => texture }, FORMAT);
  renderer.render(matrix);

  const bytesPerRow = Math.ceil((width * BYTES_PER_PIXEL) / ROW_ALIGNMENT) * ROW_ALIGNMENT;
  const readback = device.createBuffer({
    label: "probe readback",
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const encoder = device.createCommandEncoder({ label: "probe readback" });
  encoder.copyTextureToBuffer({ texture }, { buffer: readback, bytesPerRow }, [width, height]);
  device.queue.submit([encoder.finish()]);

  const scopeError = await device.popErrorScope();
  if (scopeError) errors.push(scopeError.message);

  await readback.mapAsync(GPUMapMode.READ);
  const padded = new Uint8Array(readback.getMappedRange());
  const rgba = new Uint8Array(width * height * BYTES_PER_PIXEL);
  for (let row = 0; row < height; row++) {
    const start = row * bytesPerRow;
    rgba.set(padded.subarray(start, start + width * BYTES_PER_PIXEL), row * width * 4);
  }
  readback.unmap();
  readback.destroy();
  texture.destroy();
  device.removeEventListener("uncapturederror", onUncaptured);

  return { width, height, viewProjection: Array.from(matrix), rgba: toBase64(rgba), errors };
}
