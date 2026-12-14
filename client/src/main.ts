import { attachOrbitControls } from "./camera/controls";
import { createOrbitCamera, viewProjection } from "./camera/orbit";
import { initGpu } from "./gpu/device";
import { createCanvasTargets } from "./gpu/targets";
import { createSyntheticHeightmap } from "./terrain/heightmap";
import { createTerrainRenderer } from "./terrain/renderer";
import { showUnsupported } from "./unsupported";

/** Matches the canvas's drawing buffer to its size on screen, in device pixels. */
function resizeToDisplay(canvas: HTMLCanvasElement, maxSize: number): boolean {
  const scale = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.min(maxSize, Math.round(canvas.clientWidth * scale)));
  const height = Math.max(1, Math.min(maxSize, Math.round(canvas.clientHeight * scale)));
  if (canvas.width === width && canvas.height === height) return false;
  canvas.width = width;
  canvas.height = height;
  return true;
}

async function start(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>("#view");
  if (!canvas) throw new Error("Missing #view canvas");

  const gpu = await initGpu(canvas);
  if (!gpu.ok) {
    showUnsupported(gpu.reason, gpu.detail);
    return;
  }

  const { device, context, format } = gpu;
  const targets = createCanvasTargets(device, context);
  const renderer = createTerrainRenderer(device, format, createSyntheticHeightmap());
  const maxSize = device.limits.maxTextureDimension2D;
  const camera = createOrbitCamera();

  // Nothing animates on its own, so a frame is drawn only when the size or
  // the camera changes.
  let frameRequested = false;
  const requestFrame = () => {
    if (frameRequested) return;
    frameRequested = true;
    requestAnimationFrame(() => {
      frameRequested = false;
      resizeToDisplay(canvas, maxSize);
      renderer.render(targets.current(), viewProjection(camera, canvas.width / canvas.height));
    });
  };

  new ResizeObserver(requestFrame).observe(canvas);
  attachOrbitControls(canvas, camera, requestFrame);
  requestFrame();

  // WebGPU validation errors do not throw. Without a listener they can pass
  // unseen, so they are sent to the console where a developer will find them.
  device.addEventListener("uncapturederror", (event) => {
    console.error(`WebGPU error: ${event.error.message}`);
  });

  // A lost device (driver reset, tab backgrounded on mobile) is reported
  // instead of leaving a frozen canvas. Recovery comes with the real renderer.
  void device.lost.then((info) => {
    if (info.reason === "destroyed") return;
    showUnsupported("no-device", `The graphics device was lost: ${info.message}`);
  });

  canvas.dataset.ready = "true";
}

start().catch((error: unknown) => {
  console.error(error);
  showUnsupported("no-device", String(error));
});
