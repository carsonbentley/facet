// Draws one world-space triangle through the camera: one render pipeline,
// one uniform buffer for the frame, one pass, three vertices.

import type { Mat4 } from "wgpu-matrix";
import shaderSource from "./shaders/triangle.wgsl?raw";

export interface Renderer {
  /** Draws one frame into the canvas's current texture. */
  render(viewProjection: Mat4): void;
}

/** Bytes in the per-frame uniform block: one mat4x4f. */
const FRAME_UNIFORM_SIZE = 64;

export function createTriangleRenderer(
  device: GPUDevice,
  context: Pick<GPUCanvasContext, "getCurrentTexture">,
  format: GPUTextureFormat,
): Renderer {
  const module = device.createShaderModule({ label: "triangle", code: shaderSource });

  const pipeline = device.createRenderPipeline({
    label: "triangle",
    layout: "auto",
    vertex: { module, entryPoint: "vs" },
    fragment: { module, entryPoint: "fs", targets: [{ format }] },
    // Both faces are drawn so the triangle stays visible from every bearing.
    primitive: { topology: "triangle-list", cullMode: "none" },
  });

  const frameUniforms = device.createBuffer({
    label: "frame uniforms",
    size: FRAME_UNIFORM_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  const frameBindGroup = device.createBindGroup({
    label: "frame",
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: frameUniforms } }],
  });

  return {
    render(viewProjection) {
      device.queue.writeBuffer(frameUniforms, 0, viewProjection);

      const encoder = device.createCommandEncoder({ label: "frame" });
      const pass = encoder.beginRenderPass({
        label: "main",
        colorAttachments: [
          {
            view: context.getCurrentTexture().createView(),
            clearValue: { r: 0.043, g: 0.059, b: 0.078, a: 1 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, frameBindGroup);
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
  };
}
