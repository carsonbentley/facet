# Facet design docs

Facet is designed in the open. These docs are written before the code they describe and are updated as each milestone lands.

| Section | What it holds |
| --- | --- |
| `architecture/overview.md` | System context, design principles, subsystems and the files they exchange |
| [`architecture/renderer/`](architecture/renderer/README.md) | The frame, coordinate systems, and streaming with level of detail; layers and shadows as they are built |
| [`architecture/pipelines/`](architecture/pipelines/terrain-sources.md) | Terrain, resort, conditions and status-adapter pipelines, starting with the Wasatch box and its lidar sources |
| `architecture/scoring.md` | Powder score factors, weights and validation |
| `adr/` | Architecture decision records, one file per decision |
| [`benchmarks/`](benchmarks/tile-encoding.md) | Measurements that decisions rest on, starting with tile encoding and tile size. [SNODAS against SNOTEL](benchmarks/snodas-against-snotel.md) is the snow grid checked at the stations for one day, and [the snapshot format](benchmarks/snapshot-format.md) is how big a day's snow is on the map. [The wind source](benchmarks/wind-source.md) is the weather model against the stations, and how big an hour of wind is. [The shadow technique](benchmarks/shadow-technique.md) is horizon maps against shadow maps, judged against shadows worked out the slow way |
| `roadmap.md` | Milestones M0 to M12 with exit criteria |

Sections appear as they are written. A path in this table without a file behind it is planned work, tracked as an issue.

## How changes land

Every task is one issue, one branch and one pull request, merged with a merge commit. Decision records that a milestone depends on merge before its code does.

## Checks

CI runs on every pull request and on `main`.

Docs: every relative link in the Markdown files must resolve.

```sh
node scripts/check-links.mjs
```

Pipeline: the arithmetic of the terrain pipeline, on small made-up grids.

```sh
python -m pytest pipeline/mosaic pipeline/pyramid
```

Client: formatting, type check, production build, the render test, and a second tile decoder checked against a tile the pipeline built.

```sh
cd client
npm ci
npm run format:check
npm run typecheck
npm run build
npm test
```

### Render test

`npm test` draws real frames and checks the pixels. It starts headless Chrome with a software WebGPU adapter (SwiftShader), so it needs no graphics card and behaves the same on a laptop and in CI. The real camera and renderer draw into offscreen color and depth textures, and both are copied back.

The main check is independent of the renderer: for a grid of pixels, the test walks a ray across the heightmap on the CPU and works out the depth the camera should see there. That has to match the GPU's depth buffer from several camera angles, including low ones where one hill hides another. A mesh in the wrong place, a missing or backwards depth test and wrong culling all fail it. Any WebGPU validation error, including a shader that does not compile, also fails the test.

Lighting is checked the same way. A small CPU copy of the shading model (`client/test/shade.mjs`) says what color each checked pixel should be, using the slope of the triangle the ray cast hit. On the smooth test hills every pixel must match within a few steps of 255, under two sun positions. Separate checks light the big hill from each compass direction and expect the flank facing the light to be the bright one, look straight down at the steepest samples on each edge of a real 1 m tile, and move the sun sliders taken from the app's own `index.html`.

The tile pyramid has its own test file (`client/test/pyramid.test.mjs`), which fetches real tiles through the app's loader and checks decoding, the choice of level of detail, the opening view, streaming, seams and missing ground. What it checks is listed on the [streaming page](architecture/renderer/streaming.md#how-it-is-tested).

Layers have their own test file too (`client/test/layers.test.mjs`): the shader the layers make compiles, a layer's colors match a CPU copy, and with every layer off the frame is unchanged. See the [layers page](architecture/renderer/layers.md#how-it-is-tested). The snow depth layer and the time slider are tested in `client/test/conditions.test.mjs`, on made-up snapshots written by the pipeline's own packer.

The camera has a test file too (`client/test/camera.test.mjs`): real pointer, wheel and key events are played into the app's controls, and the test checks that the ground follows a drag, that the target stays on the ground and inside the built area, and that a camera that would be inside a mountain is lifted over it.

The same depth and lighting checks run on real ground: one 1 m tile of the Alta test pyramid, fetched and decoded by the app's own loader and drawn on its own. It is 512 m of steep ground with a summit inside it, so one pixel is about one sample in the close views. Until M3 this was a separate tile in an older packing, cut by hand for M1. That tile and its loader are gone, and everything the client draws or tests now comes from the pyramid.

It needs Chrome or Chromium installed. Set `CHROME_PATH` if it is not in a standard place. Each frame is saved as a PNG in `client/test/output/`, and CI uploads that folder when the job fails.

The test does not cover the visible canvas itself. Headless Chrome with a software adapter cannot present a WebGPU canvas, so presentation is checked on the deployed page.

## Running the client

```sh
cd client
npm ci
npm run dev
```

The page needs a browser with WebGPU (see [ADR 001](adr/001-webgpu-only.md)). Without it, the unsupported screen is shown instead.

Drag to orbit the camera around its target. Scroll or pinch to zoom. The light is the map maker's, from the north-west, until "Light from the real sun" is switched on. Then a date and a time of day, in mountain time, put the sun where it stood.

## Deploys

Every push to `main` that touches `client/` builds the client and publishes it to GitHub Pages at <https://carsonbentley.github.io/facet/>. The workflow is `.github/workflows/deploy.yml`. The client stays on GitHub Pages; terrain tiles and other published data go to Cloudflare R2 from M2 on ([ADR 018](adr/018-storage-and-compute-host.md)). Until that bucket exists, the Alta test pyramid (16.8 MB) is committed under `client/public/tiles/alta-dev/` and served with the page.
