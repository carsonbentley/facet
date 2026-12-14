// What a frame is drawn into: a color image and a depth buffer of the same
// size. The renderer only ever sees this pair, so it draws the same way into
// the canvas and into an offscreen texture in the render test.

/**
 * 32-bit float depth, used reversed: 1 at the near plane, falling toward 0
 * far away. Floats are densest near 0, which cancels the way perspective
 * crowds depth values near the camera. The result is even precision from a
 * few meters out to the far side of a mountain range.
 */
export const DEPTH_FORMAT: GPUTextureFormat = "depth32float";
/** The depth value of "nothing drawn here", the farthest possible. */
export const DEPTH_CLEAR = 0;
/** A fragment is kept when it is nearer, which in reversed depth means greater. */
export const DEPTH_COMPARE: GPUCompareFunction = "greater";

export interface FrameTarget {
  color: GPUTextureView;
  depth: GPUTextureView;
}

export interface CanvasTargets {
  /** The canvas's current texture plus a depth buffer that matches its size. */
  current(): FrameTarget;
}

/** Pairs a canvas context with a depth buffer and keeps their sizes in step. */
export function createCanvasTargets(device: GPUDevice, context: GPUCanvasContext): CanvasTargets {
  let depth: GPUTexture | undefined;

  return {
    current() {
      const color = context.getCurrentTexture();
      if (!depth || depth.width !== color.width || depth.height !== color.height) {
        depth?.destroy();
        depth = device.createTexture({
          label: "canvas depth",
          size: [color.width, color.height],
          format: DEPTH_FORMAT,
          usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });
      }
      return { color: color.createView(), depth: depth.createView() };
    },
  };
}
