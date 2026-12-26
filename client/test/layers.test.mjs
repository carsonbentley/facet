// Layer test: the layer contract of ADR 012, and the elevation layer as
// its first user. Draws real frames in headless Chrome with a layer on and
// checks the pixels against the CPU copy of the layer in shade.mjs.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { callProbe, loadTerrain, openHarness, renderFrame, renderTiles } from "./browser.mjs";
import { compareShading, correlation } from "./checks.mjs";
import { writePng } from "./image.mjs";
import {
  ASPECT_FLAT,
  aspectDegrees,
  aspectSector,
  SLOPE_BANDS,
  slopeBand,
  slopeDegrees,
} from "./shade.mjs";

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

test("the page has a switch for every layer, each works alone, and a layer that is on shows its legend", async () => {
  const { layers } = await callProbe(harness.page, "layerInfo");
  const ids = layers.map((layer) => layer.id);
  assert.deepEqual(ids, ["elevation", "snow_depth", "wind", "slope", "aspect", "runs"]);
  // On one at a time, then off in another order, so every pair is on together once.
  const clicks = [
    ...["slope", "elevation", "aspect", "snow_depth", "wind", "runs"],
    ...["wind", "slope", "aspect", "runs", "elevation", "snow_depth"],
  ];
  const { hiddenInPage, panelHidden, states, changes } = await callProbe(
    harness.page,
    "clickLayerSwitches",
    clicks,
  );
  // The panel is empty and hidden in the page itself, and shown once it has switches.
  assert.equal(hiddenInPage, true);
  assert.equal(panelHidden, false);
  assert.equal(changes, clicks.length);
  assert.equal(states.length, clicks.length + 1);

  const on = new Set();
  for (const [step, state] of states.entries()) {
    if (step > 0) {
      const id = clicks[step - 1];
      if (!on.delete(id)) on.add(id);
    }
    assert.deepEqual(
      state.map((entry) => entry.id),
      ids,
    );
    for (const [index, entry] of state.entries()) {
      const where = `after ${step} clicks, ${entry.id}`;
      assert.equal(entry.title, layers[index].title, where);
      assert.equal(entry.checked, on.has(entry.id), where);
      assert.equal(entry.strength, on.has(entry.id) ? 1 : 0, where);
      assert.equal(entry.legendShown, on.has(entry.id), where);
      // The legend is the layer's own, color for color.
      assert.deepEqual(
        entry.legend.map(({ color, label }) => ({ color: color.replaceAll(",", ""), label })),
        layers[index].legend,
        where,
      );
      // And its note, for a layer that has one, word for word.
      assert.equal(entry.note, layers[index].note, where);
    }
  }
  assert.equal(on.size, 0);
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

test("a layer that has not got what it shows cannot be switched on, and is switched off when it loses it", async () => {
  const steps = ["runs", "+runs", "runs", "-runs", "runs", "+runs"];
  const { states, changes } = await callProbe(harness.page, "clickLayerSwitches", steps, ["runs"]);
  const runs = states.map((state) => state.find((entry) => entry.id === "runs"));
  const read = ({ checked, strength, legendShown, disabled }) => ({
    checked,
    strength,
    legendShown,
    disabled,
  });
  const off = { checked: false, strength: 0, legendShown: false };
  const on = { checked: true, strength: 1, legendShown: true };
  assert.deepEqual(runs.map(read), [
    // Waiting for its lines.
    { ...off, disabled: true },
    // A click on a switch that cannot be used does nothing.
    { ...off, disabled: true },
    // The lines arrive. The layer is not switched on for the reader.
    { ...off, disabled: false },
    { ...on, disabled: false },
    // The lines are lost while it is on.
    { ...off, disabled: true },
    { ...off, disabled: true },
    { ...off, disabled: false },
  ]);
  // The one click that worked, and the layer being switched off under the reader.
  assert.equal(changes, 2);
  // The other layers' switches were never held back.
  for (const entry of states[0]) assert.equal(entry.disabled, entry.id === "runs", entry.id);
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

/** A compared pixel this close to where a band starts, in degrees, may be either side of the line. */
const NEAR_A_BAND = 1;
const nearABand = ({ gradient }) =>
  SLOPE_BANDS.some((start) => Math.abs(slopeDegrees(gradient) - start) < NEAR_A_BAND);

test("the hills are colored by slope in the band the model says", async () => {
  const layers = { slope: 1 };
  const frame = await draw("layer-slope-hills", undefined, layers);
  const { errors } = compareShading(frame, [hills], hills, undefined, layers);
  const clear = errors.filter((error) => !nearABand(error));
  // The big hill is 41 degrees at its steepest: level ground and the first two bands are all there.
  const inBand = [-1, 0, 1].map(
    (band) => clear.filter(({ gradient }) => slopeBand(slopeDegrees(gradient)) === band).length,
  );
  assert.ok(
    inBand.every((count) => count >= 5),
    `pixels compared under 30, in 30 to 35 and in 35 to 45 degrees: ${inBand}`,
  );
  for (const { column, row, drawn, expected, off } of clear) {
    assert.ok(off <= 8, `pixel (${column}, ${row}): drawn ${drawn}, the model says ${expected}`);
  }
  // The same pixels do not fit the ground with no layer where there is a band.
  const plain = compareShading(frame, [hills]).errors.filter(
    (error) => !nearABand(error) && slopeBand(slopeDegrees(error.gradient)) >= 0,
  );
  assert.ok(median(plain) > 30, "the banded ground looks like the ground with no layer");
});

test("the real tile is colored by slope as the model says", async () => {
  const layers = { slope: 1 };
  const frame = await draw("layer-slope-tile", TILE_NAME, layers);
  const { errors } = compareShading(frame, [tile], tile, undefined, layers);
  const clear = errors.filter((error) => !nearABand(error));
  const banded = clear.filter(({ gradient }) => slopeBand(slopeDegrees(gradient)) >= 0);
  if (process.env.RENDER_TEST_VERBOSE) console.log(clear.length, banded.length, median(clear));
  assert.ok(clear.length >= 30, `only ${clear.length} pixels were compared`);
  assert.ok(banded.length >= 10, `only ${banded.length} of them are 30 degrees or steeper`);
  assert.ok(median(clear) <= 4, `half the pixels are more than ${median(clear)} steps off`);
  assert.ok(median(banded) <= 12, `half the steep pixels are ${median(banded)} steps off`);
});

/** The share of the frame's pixels that differ by more than 8 of 255 steps between two frames. */
function clearShare(a, b) {
  let clear = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    const off = Math.max(
      Math.abs(a.rgba[i] - b.rgba[i]),
      Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
      Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
    );
    if (off > 8) clear++;
  }
  return clear / (a.width * a.height);
}

test("the slope bands are the same from a coarse tile as from the fine tiles under it", async () => {
  // The pair the pyramid test lights the same: a 2 m tile and the four
  // 1 m tiles under it, from where selection may draw either.
  const coarse = "1/25/89";
  const fine = ["0/50/178", "0/51/178", "0/50/179", "0/51/179"];
  const parent = await loadTerrain(harness.page, `alta-dev/${coarse}`);
  const side = (parent.size - 1) * parent.spacing;
  const camera = {
    target: [parent.west + side / 2, parent.north - side / 2, parent.maxHeight],
    distance: 700,
    elevation: (70 * Math.PI) / 180,
    azimuth: (30 * Math.PI) / 180,
  };
  const pair = async (label, options) => {
    const shot = async (keys, which) => {
      const frame = await renderTiles(harness.page, "alta-dev", keys, camera, 640, 400, options);
      writePng(frame, `${OUTPUT_DIR}layer-slope-${label}-${which}.png`);
      assert.deepEqual(frame.errors, [], "WebGPU reported errors");
      return frame;
    };
    return clearShare(await shot([coarse], "coarse"), await shot(fine, "fine"));
  };
  const banded = await pair("morphed", { layers: { slope: 1 } });
  const plain = await pair("own-samples", { layers: { slope: 1 }, morph: false });
  const off = await pair("no-layer", {});
  if (process.env.RENDER_TEST_VERBOSE) console.log({ banded, plain, off });
  assert.ok(banded <= 0.01, `${(banded * 100).toFixed(2)}% of the pixels change at a level change`);
  // Drawn from their own samples the two differ far more: the check can tell.
  assert.ok(plain > 5 * banded, `from their own samples only ${(plain * 100).toFixed(2)}% differ`);
});

/** A compared pixel this close to the line between two sectors, in degrees, may be either side of it. */
const NEAR_A_SECTOR = 4;
const nearASector = ({ gradient }) =>
  Math.abs(((aspectDegrees(gradient) + 22.5) % 45) - 22.5) > 22.5 - NEAR_A_SECTOR ||
  Math.abs(slopeDegrees(gradient) - ASPECT_FLAT) < 1;

test("the hills are colored by the way each slope faces", async () => {
  const layers = { aspect: 1 };
  // From straight above every side of both hills is in view.
  const camera = { elevation: (80 * Math.PI) / 180 };
  const frame = await renderFrame(harness.page, camera, WIDTH, HEIGHT, undefined, {}, layers);
  writePng(frame, `${OUTPUT_DIR}layer-aspect-hills.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  const { errors } = compareShading(frame, [hills], hills, undefined, layers);
  const clear = errors.filter((error) => !nearASector(error));
  // Flat ground and all eight sectors are there.
  const counts = [-1, 0, 1, 2, 3, 4, 5, 6, 7].map(
    (sector) => clear.filter(({ gradient }) => aspectSector(gradient) === sector).length,
  );
  assert.ok(
    counts.every((count) => count >= 1) && clear.length >= 50,
    `pixels compared on flat ground and facing N, NE, E, SE, S, SW, W, NW: ${counts}`,
  );
  for (const { column, row, drawn, expected, off } of clear) {
    assert.ok(off <= 8, `pixel (${column}, ${row}): drawn ${drawn}, the model says ${expected}`);
  }
  const plain = compareShading(frame, [hills]).errors.filter(
    (error) => !nearASector(error) && aspectSector(error.gradient) >= 0,
  );
  assert.ok(median(plain) > 30, "the colored ground looks like the ground with no layer");
});

test("the real tile is colored by aspect as the model says", async () => {
  const layers = { aspect: 1 };
  const frame = await draw("layer-aspect-tile", TILE_NAME, layers);
  const { errors } = compareShading(frame, [tile], tile, undefined, layers);
  const clear = errors.filter((error) => !nearASector(error));
  if (process.env.RENDER_TEST_VERBOSE) console.log(clear.length, median(clear));
  assert.ok(clear.length >= 30, `only ${clear.length} pixels were compared`);
  assert.ok(median(clear) <= 4, `half the pixels are more than ${median(clear)} steps off`);
});
