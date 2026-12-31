# Tile Worker

The only public way to read Facet's storage bucket. The bucket is private; this Worker reads it through a binding and answers the page from `facet-tiles.<account>.workers.dev`. Why it exists and what it guards against are in [ADR 027](../docs/adr/027-tiles-through-a-worker.md) and [the free-tier budget page](../docs/architecture/pipelines/free-tier-budget.md).

| File | What it is |
| --- | --- |
| `src/index.js` | The Worker. Serves `/terrain/…`, `/resorts/…`, `/conditions/…` and `/horizons/…` with the headers the upload set, from Cloudflare's cache when it can. Refuses query strings, other folders and anything but GET and HEAD |
| `wrangler.toml` | Its name, its one binding to the bucket, and that it is served on `workers.dev` only |
| `test/worker.test.mjs` | Tests against a stand-in bucket and cache that count what they are asked. They run in CI |

## Run it

```sh
cd worker
npm ci
npm test
npx wrangler dev --local   # the real runtime on this machine, with an empty local bucket
```

It is deployed by the "Deploy tile Worker" workflow on every merge that touches this folder. Do not deploy by hand: the workflow first checks that the account is not near a free allowance.
