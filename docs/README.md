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

Client: formatting, type check and production build.

```sh
cd client
npm ci
npm run format:check
npm run typecheck
npm run build
```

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
