# Format benchmarks

The measurement behind ADR 010: how a terrain tile should be stored, and how big a tile should be. The findings are written up in [the benchmark page](../../docs/benchmarks/tile-encoding.md).

The measurement behind ADR 029, where wind comes from and how big an hour of it is, has [its own page](../../docs/benchmarks/wind-source.md) as well.

The measurement behind ADR 015, how the ground shades the ground, has [a page](../../docs/benchmarks/shadow-technique.md) too.

The measurement behind ADR 028 is here too: how a day's snow should be stored for the page. Its findings are in [a page of their own](../../docs/benchmarks/snapshot-format.md).

| File | What it is |
| --- | --- |
| `bench_encodings.py` | Cuts sample tiles from real lidar and measures every candidate format's size and error |
| `requirements.txt` | The Python packages it needs, including the formats under test |
| [`results/sizes.md`](results/sizes.md), `results/sizes.json` | What it measured |
| [`results/decode.md`](results/decode.md), `results/decode.json` | Decode times from [`client/bench/decode.mjs`](../../client/bench/decode.mjs), which runs in a browser |
| `bench_snapshot.py` | Puts real SNODAS days on the terrain's grid at three spacings and measures every candidate encoding's size, and how far the result is from the source |
| [`results/snapshot.md`](results/snapshot.md), `results/snapshot.json` | What it measured |
| `bench_wind.py` | Reads real hours of the HRRR model's wind, puts them on the conditions grid, and measures how big an hour is and how far the model is from the stations in the box |
| [`results/wind.md`](results/wind.md), `results/wind.json` | What it measured |
| `bench_shadow.py` | Works out the Alta test area's shadows the slow way for a December day, and measures horizon maps and shadow maps against them: how far a shadow's edge is out, how big the files are, how long they take to make |
| [`results/shadow.md`](results/shadow.md), `results/shadow.json` | What it measured |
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

The snapshot script reads SNODAS's daily files, which are downloaded first. Each is about 17 MB:

```sh
curl -O https://noaadata.apps.nsidc.org/NOAA/G02158/masked/2026/12_Dec/SNODAS_20261219.tar
curl -O https://noaadata.apps.nsidc.org/NOAA/G02158/masked/2023/04_Apr/SNODAS_20230401.tar
.venv/bin/python pipeline/bench/bench_snapshot.py SNODAS_20261219.tar SNODAS_20230401.tar
```

It takes ten seconds and writes the same `snapshot.json` every time.

The wind script fetches what it needs itself, about 9 MB for each hour, and asks the National Weather Service for the stations' readings. The weather service keeps those for about a week, so the days must be in the last seven:

```sh
.venv/bin/python pipeline/bench/bench_wind.py 2026-12-19 2026-12-20 2026-12-21
```

It takes about two minutes a day the first time and keeps what it fetched in `wind-cache/`. Its numbers are for the days it is given, so a later run writes a different `wind.json`.

The shadow script needs nothing fetched: it reads the test area's tiles from `client/public/tiles/alta-dev/`.

```sh
.venv/bin/python pipeline/bench/bench_shadow.py
```

It takes about half an hour on four processors. `--quick` runs a corner of the area in a minute and writes nothing. The sizes and errors in `shadow.json` are the same every time; the seconds are the machine's.

No script here runs in CI. They are a measurement, rerun when a new format is worth trying, not a check.
