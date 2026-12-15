// Draws one heightmap tile as a grid mesh. The grid is flat in memory: each
// vertex finds its own position and height from its index, in the shader.

import type { Mat4 } from "wgpu-matrix";
import { DEPTH_CLEAR, DEPTH_COMPARE, DEPTH_FORMAT, type FrameTarget } from "../gpu/targets";
import shaderSource from "../shaders/terrain.wgsl?raw";
import type { Heightmap } from "./heightmap";

/** What changes from one frame to the next. */
export interface FrameView {
  viewProjection: Mat4;
  /** Unit vector from the ground toward the sun, in world space. */
  sunDirection: readonly [number, number, number];
}

export interface TerrainRenderer {
  /** Draws one frame into the target. */
  render(target: FrameTarget, view: FrameView): void;
}

/** Bytes in the per-frame uniform block. See `Frame` in terrain.wgsl. */
const FRAME_UNIFORM_SIZE = 80;
/** Where the sun direction starts in that block, after the mat4x4f. */
const SUN_DIRECTION_OFFSET = 64;
/** Bytes in the per-tile uniform block. See `Tile` in terrain.wgsl. */
const TILE_UNIFORM_SIZE = 24;

/**
 * Two triangles per grid cell, counter-clockwise when seen from above.
 * Vertex numbers are heightmap sample numbers: `row * size + column`.
 */
export function buildGridIndices(size: number): Uint32Array {
  const cells = size - 1;
  const indices = new Uint32Array(cells * cells * 6);
  let next = 0;
  for (let row = 0; row < cells; row++) {
    for (let column = 0; column < cells; column++) {
      const northWest = row * size + column;
      const northEast = northWest + 1;
      const southWest = northWest + size;
      const southEast = southWest + 1;
      indices.set([southWest, southEast, northEast, southWest, northEast, northWest], next);
      next += 6;
    }
  }
  return indices;
}

export function createTerrainRenderer(
  device: GPUDevice,
  format: GPUTextureFormat,
  heightmap: Heightmap,
): TerrainRenderer {
  const module = device.createShaderModule({ label: "terrain", code: shaderSource });

  const pipeline = device.createRenderPipeline({
    label: "terrain",
    layout: "auto",
    vertex: { module, entryPoint: "vs" },
    fragment: { module, entryPoint: "fs", targets: [{ format }] },
    // The underside of the ground is never seen, so it is not drawn.
    primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "back" },
    depthStencil: { format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: DEPTH_COMPARE },
  });

  // Group 0 changes every frame (the camera and the sun). Group 1 belongs to the tile.
  const frameData = new Float32Array(FRAME_UNIFORM_SIZE / Float32Array.BYTES_PER_ELEMENT);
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

  const { size } = heightmap;
  const heightTexture = device.createTexture({
    label: "heightmap",
    size: [size, size],
    // One 32-bit float per sample: heights in meters, with no packing to undo.
    format: "r32float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture(
    { texture: heightTexture },
    heightmap.heights,
    { bytesPerRow: size * Float32Array.BYTES_PER_ELEMENT },
    [size, size],
  );

  const tileData = new DataView(new ArrayBuffer(TILE_UNIFORM_SIZE));
  tileData.setFloat32(0, heightmap.west, true);
  tileData.setFloat32(4, heightmap.north, true);
  tileData.setFloat32(8, heightmap.spacing, true);
  tileData.setUint32(12, size, true);
  tileData.setFloat32(16, heightmap.minHeight, true);
  tileData.setFloat32(20, heightmap.maxHeight, true);
  const tileUniforms = device.createBuffer({
    label: "tile uniforms",
    size: TILE_UNIFORM_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(tileUniforms, 0, tileData);

  const tileBindGroup = device.createBindGroup({
    label: "tile",
    layout: pipeline.getBindGroupLayout(1),
    entries: [
      { binding: 0, resource: { buffer: tileUniforms } },
      { binding: 1, resource: heightTexture.createView() },
    ],
  });

  const indices = buildGridIndices(size);
  const indexBuffer = device.createBuffer({
    label: "grid indices",
    size: indices.byteLength,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(indexBuffer, 0, indices);

  return {
    render(target, view) {
      frameData.set(view.viewProjection, 0);
      frameData.set(view.sunDirection, SUN_DIRECTION_OFFSET / Float32Array.BYTES_PER_ELEMENT);
      device.queue.writeBuffer(frameUniforms, 0, frameData);

      const encoder = device.createCommandEncoder({ label: "frame" });
      const pass = encoder.beginRenderPass({
        label: "main",
        colorAttachments: [
          {
            view: target.color,
            clearValue: { r: 0.043, g: 0.059, b: 0.078, a: 1 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
        depthStencilAttachment: {
          view: target.depth,
          depthClearValue: DEPTH_CLEAR,
          depthLoadOp: "clear",
          depthStoreOp: "store",
        },
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, frameBindGroup);
      pass.setBindGroup(1, tileBindGroup);
      pass.setIndexBuffer(indexBuffer, "uint32");
      pass.drawIndexed(indices.length);
      pass.end();
      device.queue.submit([encoder.finish()]);
    },
  };
}
