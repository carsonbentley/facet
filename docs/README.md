# Facet design docs

Facet is designed in the open. These docs are written before the code they describe and are updated as each milestone lands.

| Section | What it holds |
| --- | --- |
| `architecture/overview.md` | System context, design principles, subsystems and the files they exchange |
| `architecture/renderer/` | Terrain, level of detail, layers, shadows, coordinate systems |
| `architecture/pipelines/` | Terrain, resort, conditions and status-adapter pipelines |
| `architecture/scoring.md` | Powder score factors, weights and validation |
| `adr/` | Architecture decision records, one file per decision |
| `roadmap.md` | Milestones M0 to M10 with exit criteria |

Sections appear as they are written. A path in this table without a file behind it is planned work, tracked as an issue.

## How changes land

Every task is one issue, one branch and one pull request, merged with a merge commit. Decision records that a milestone depends on merge before its code does.

## Checks

CI runs on every pull request and on `main`.

Docs: every relative link in the Markdown files must resolve.

```sh
node scripts/check-links.mjs
```

Client: formatting, type check, production build and the render test.

```sh
cd client
npm ci
npm run format:check
npm run typecheck
npm run build
npm test
```

### Render test

`npm test` draws real frames and checks the pixels. It starts headless Chrome with a software WebGPU adapter (SwiftShader), so it needs no graphics card and behaves the same on a laptop and in CI. The real camera and renderer draw into an offscreen texture, the pixels are copied back, and the test compares them with where the camera math says the geometry should land: how much of the frame is covered, where its center is, and the colors near each corner. Any WebGPU validation error, including a shader that does not compile, also fails the test.

It needs Chrome or Chromium installed. Set `CHROME_PATH` if it is not in a standard place. Each frame is saved as a PNG in `client/test/output/`, and CI uploads that folder when the job fails.

The test does not cover the visible canvas itself. Headless Chrome cannot read that surface back, so presentation is checked on the deployed page.

## Running the client

```sh
cd client
npm ci
npm run dev
```

The page needs a browser with WebGPU (see [ADR 001](adr/001-webgpu-only.md)). Without it, the unsupported screen is shown instead.

Drag to orbit the camera around its target. Scroll or pinch to zoom.

## Deploys

Every push to `main` that touches `client/` builds the client and publishes it to GitHub Pages at <https://carsonbentley.github.io/facet/>. The workflow is `.github/workflows/deploy.yml`. Hosting is revisited at M2, when terrain tiles need object storage (ADR 018).
