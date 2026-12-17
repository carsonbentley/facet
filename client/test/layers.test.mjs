// Layer test: the layer contract of ADR 012, and the elevation layer as
// its first user. Draws real frames in headless Chrome with a layer on and
// checks the pixels against the CPU copy of the layer in shade.mjs.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { callProbe, loadTerrain, openHarness, renderFrame } from "./browser.mjs";
import { compareShading, correlation } from "./checks.mjs";
import { writePng } from "./image.mjs";

const WIDTH = 384;
const HEIGHT = 256;
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;
/** The real tile the render test draws: 512 m of ground at Alta, about 2,900 to 3,300 m up. */
const TILE_NAME = "alta-dev/0/49/184";

let harness;
let hills;
let tile;

before(async () => {
  harness = await openHarness();
  hills = await loadTerrain(harness.page);
  tile = await loadTerrain(harness.page, TILE_NAME);
});

after(async () => {
  await harness?.close();
});

async function draw(name, source, layers = {}) {
  const frame = await renderFrame(harness.page, {}, WIDTH, HEIGHT, source, {}, layers);
  writePng(frame, `${OUTPUT_DIR}${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  return frame;
}

const median = (errors) => {
  const offs = errors.map((error) => error.off).sort((a, b) => a - b);
  return offs[Math.floor(offs.length / 2)];
};

test("the page's layers make a sound shader and each has a legend", async () => {
  const { layers, shaderErrors } = await callProbe(harness.page, "layerInfo");
  assert.deepEqual(shaderErrors, []);
  assert.ok(layers.some((layer) => layer.id === "elevation"));
  for (const layer of layers) {
    assert.ok(layer.title.length > 0, `${layer.id} has no title`);
    assert.ok(layer.legend.length >= 2, `${layer.id} has no legend`);
    for (const { color, label } of layer.legend) {
      assert.match(color, /^rgb\(\d+ \d+ \d+\)$/, `${layer.id}: ${color}`);
      assert.ok(label.length > 0);
    }
  }
});

test("a mistake in a layer's shader is reported with the layer's name", async () => {
  const errors = await callProbe(
    harness.page,
    "shaderErrorsWith",
    "broken",
    "fn layer_broken(surface: Surface, values: LayerValues) -> vec4f {\n  return nothing_by_this_name;\n}",
  );
  assert.ok(errors.length > 0, "the compiler found nothing wrong");
  assert.ok(
    errors.every((error) => error.startsWith('layer "broken": ')),
    `not named: ${errors.join(" | ")}`,
  );
});

test("the hills are colored by elevation as the model says", async () => {
  const frame = await draw("layer-elevation-hills", undefined, { elevation: 1 });
  const { errors } = compareShading(frame, [hills], hills, undefined, { elevation: 1 });
  assert.ok(errors.length >= 60, `only ${errors.length} pixels were compared`);
  for (const { column, row, drawn, expected, off } of errors) {
    assert.ok(off <= 8, `pixel (${column}, ${row}): drawn ${drawn}, the model says ${expected}`);
  }
  // And not as the ground with no layer.
  const plain = compareShading(frame, [hills]);
  assert.ok(median(plain.errors) > 30, "the frame looks like the ground with no layer");
});

for (const strength of [1, 0.5]) {
  test(`the real tile is colored by elevation as the model says: strength ${strength}`, async () => {
    const layers = { elevation: strength };
    const frame = await draw(`layer-elevation-tile-${strength}`, TILE_NAME, layers);
    const { errors, drawnBrightness, expectedBrightness } = compareShading(
      frame,
      [tile],
      tile,
      undefined,
      layers,
    );
    assert.ok(errors.length >= 50, `only ${errors.length} pixels were compared`);
    const together = correlation(drawnBrightness, expectedBrightness);
    if (process.env.RENDER_TEST_VERBOSE) console.log(strength, median(errors), together);
    assert.ok(median(errors) <= 3, `half the pixels are more than ${median(errors)} steps off`);
    assert.ok(together >= 0.95, `brightness follows the model only ${together.toFixed(3)}`);
    // The model at another strength does not fit: the strength is used.
    const other = compareShading(frame, [tile], tile, undefined, { elevation: 1.5 - strength });
    assert.ok(median(other.errors) > 10, "the frame fits the other strength as well");
  });
}

test("with the layer switched off again the frame is the one drawn before", async () => {
  const before = await draw("layer-off-before", TILE_NAME);
  await draw("layer-on-between", TILE_NAME, { elevation: 1 });
  const after = await draw("layer-off-after", TILE_NAME);
  assert.ok(before.rgba.equals(after.rgba), "the frame changed");
  const { errors } = compareShading(after, [tile]);
  assert.ok(median(errors) <= 3, "the frame with no layer is not the plain ground");
});
