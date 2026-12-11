// Acquires a WebGPU device and a configured canvas context.
//
// Support is decided by feature detection, never by user-agent sniffing
// (ADR 001): the app runs anywhere `requestAdapter()` returns an adapter.

export type GpuFailure =
  /** The browser has no WebGPU API at all. */
  | "no-webgpu"
  /** The API exists but no adapter is available (blocked driver, no GPU, disabled). */
  | "no-adapter"
  /** An adapter was found but would not hand out a device. */
  | "no-device"
  /** The canvas would not give a WebGPU context. */
  | "no-context";

export type GpuInit =
  | {
      ok: true;
      device: GPUDevice;
      context: GPUCanvasContext;
      format: GPUTextureFormat;
    }
  | { ok: false; reason: GpuFailure; detail?: string };

export async function initGpu(canvas: HTMLCanvasElement): Promise<GpuInit> {
  if (!("gpu" in navigator) || !navigator.gpu) {
    return { ok: false, reason: "no-webgpu" };
  }

  let adapter: GPUAdapter | null;
  try {
    adapter = await navigator.gpu.requestAdapter();
  } catch (error) {
    return { ok: false, reason: "no-adapter", detail: String(error) };
  }
  if (!adapter) {
    return { ok: false, reason: "no-adapter" };
  }

  let device: GPUDevice;
  try {
    device = await adapter.requestDevice();
  } catch (error) {
    return { ok: false, reason: "no-device", detail: String(error) };
  }

  const context = canvas.getContext("webgpu");
  if (!context) {
    device.destroy();
    return { ok: false, reason: "no-context" };
  }

  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: "opaque" });

  return { ok: true, device, context, format };
}
