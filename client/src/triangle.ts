// Draws the hello-triangle: one render pipeline, one pass, three vertices.

import shaderSource from "./shaders/triangle.wgsl?raw";

export interface Renderer {
  /** Draws one frame into the canvas's current texture. */
  render(): void;
}

export function createTriangleRenderer(
  device: GPUDevice,
  context: GPUCanvasContext,
  format: GPUTextureFormat,
): Renderer {
  const module = device.createShaderModule({ label: "triangle", code: shaderSource });

  const pipeline = device.createRenderPipeline({
    label: "triangle",
    layout: "auto",
    vertex: { module, entryPoint: "vs" },
    fragment: { module, entryPoint: "fs", targets: [{ format }] },
    primitive: { topology: "triangle-list" },
  });

  return {
    render() {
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
      pass.draw(3);
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
  };
}
