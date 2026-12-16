# Tile encoding benchmark

The measurement behind ADR 010: how a terrain tile should be stored, and how big a tile should be. The findings are written up in [the benchmark page](../../docs/benchmarks/tile-encoding.md).

| File | What it is |
| --- | --- |
| `bench_encodings.py` | Cuts sample tiles from real lidar and measures every candidate format's size and error |
| `requirements.txt` | The Python packages it needs, including the formats under test |
| [`results/sizes.md`](results/sizes.md), `results/sizes.json` | What it measured |
| [`results/decode.md`](results/decode.md), `results/decode.json` | Decode times from [`client/bench/decode.mjs`](../../client/bench/decode.mjs), which runs in a browser |
| `data/` | Payload files for the browser test. Written by the script and ignored by git |

## Run it

From the repository root:

```sh
python -m venv .venv
.venv/bin/pip install -r pipeline/bench/requirements.txt
.venv/bin/python pipeline/bench/bench_encodings.py

cd client
npm ci
node bench/decode.mjs
```

The Python script reads about 8 million samples from the USGS file over HTTP, so it needs a network connection, or `--source` with a local copy of the file. It takes a few minutes, nearly all of it brotli at its highest setting, and writes the same `sizes.json` every time.

The browser script needs Chrome or Chromium, found the same way as for the render test (`CHROME_PATH` overrides). Its times depend on the machine, so `decode.md` says which machine they are from.

Neither script runs in CI. They are a measurement, rerun when a new format is worth trying, not a check.
