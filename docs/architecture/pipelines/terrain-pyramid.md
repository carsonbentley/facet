# Terrain pyramid: tiles and the manifest

The second stage of the terrain pipeline ([ADR 005](../../adr/005-terrain-source-and-pipeline.md)). It cuts the [mosaic](terrain-mosaic.md) into the tiles the client downloads, at nine levels of detail, in the addressing and encoding that [ADR 010](../../adr/010-tile-addressing-and-encoding.md) fixed, and writes the manifest that tells the client what exists.

- **Code:** [`pipeline/pyramid/`](../../../pipeline/pyramid/README.md)
- **The whole range:** [whole-box build](terrain-box.md), which runs this stage a cell at a time
- **Test area output:** [`pipeline/pyramid/results/alta-seam/`](../../../pipeline/pyramid/results/alta-seam/manifest.json), built on 2026-12-16

## What it does

Given a rectangle in UTM meters, `pyramid.py`:

1. **Widens it to whole tiles.** A level 0 tile is 512 m on a side, counted from the north-west corner of the Wasatch box. The rectangle grows to the tile lines around it, plus the one extra row and column of samples that neighboring tiles share.
2. **Builds the mosaic** for that rectangle by calling the mosaic stage.
3. **Cuts level 0**, one tile per 512 m square, 513 samples on a side. The last row and column of a tile are the first of its neighbors, so two tiles drawn side by side meet without a crack.
4. **Cuts the coarser levels.** Level 1 keeps every second sample of level 0, level 2 every second sample of level 1, up to level 8 at 256 m spacing. Nothing is averaged. A sample at any level is a height a survey measured at that spot, and a coarse tile agrees exactly with the fine tiles under it wherever they share a sample.
5. **Encodes each tile** as FHT1: a 16-byte header, then heights as whole steps above the tile's lowest point (2 cm at levels 0 and 1, 5 cm above), each stored as its difference from what its three finished neighbors predict, then brotli.
6. **Writes the manifest.** `manifest.json` lists every tile that exists at every level, the grid origin, the step per level, which surveys supplied the ground, and one hash over all the tiles.
7. **Checks its own output.** Every tile is read back from disk, decoded, and compared with the mosaic. A sample more than half a step off stops the run.

A tile is written only if it holds ground inside it. A tile whose only data is the edge it shares with a neighbor is skipped, and the manifest says so by not listing it. The client never asks for a tile the manifest does not name.

## The test area

The same 4 km square at Alta as the mosaic stage, widened to 9 by 9 level 0 tiles (4,608 m on a side, 21.2 square kilometers).

| Level | Spacing | Height step | Tiles | Size |
| --- | --- | --- | --- | --- |
| 0 | 1 m | 2 cm | 81 | 10.09 MB |
| 1 | 2 m | 2 cm | 25 | 3.57 MB |
| 2 | 4 m | 5 cm | 9 | 0.89 MB |
| 3 | 8 m | 5 cm | 4 | 0.27 MB |
| 4 | 16 m | 5 cm | 1 | 83 kB |
| 5 | 32 m | 5 cm | 1 | 25 kB |
| 6 | 64 m | 5 cm | 1 | 7 kB |
| 7 | 128 m | 5 cm | 1 | 2 kB |
| 8 | 256 m | 5 cm | 1 | 1 kB |
| All | | | 124 | 14.94 MB |

- **Size.** Level 0 comes to 0.48 MB per square kilometer and the levels above it add 48%. The [benchmark](../../benchmarks/tile-encoding.md) put the 1 cm figure at about 0.55 MB and the extra levels at about half again, so this is in line with it.
- **Accuracy.** The worst sample in any tile is 2.49 cm from the mosaic, which is half of the 5 cm step, the most rounding can cost.
- **Time.** About a minute, nearly all of it brotli at its highest setting. That is paid once per build and nothing per download.
- **Same bytes every time.** Two runs gave identical files. The manifest has no clock time in it for that reason, and the tile hash in it (`fd9d1cf5…`) is how a later run proves it built the same thing.

## The copy the page serves

The client now loads the pyramid ([Streaming and level of detail](../renderer/streaming.md)). Until the storage host exists, the test area is served with the page from GitHub Pages, which cannot send `Content-Encoding: br` for a stored file. That copy is built with the fallback ADR 010 names:

```sh
.venv/bin/python pipeline/pyramid/pyramid.py --compression gzip --version alta-dev
cp -r pipeline/pyramid/data/terrain/alta-dev/. client/public/tiles/alta-dev/
```

It is 16.8 MB, 12% more than brotli, as the benchmark predicted. The packing inside is the same, the manifest says `"contentEncoding": "gzip"`, and the build reads every tile back the same way. The client undoes gzip itself.

## How it is tested

- **The arithmetic, in CI.** `test_codec.py` and `test_grid.py` run on small made-up grids: encode and decode give back the same steps, missing ground stays missing, relief too tall for 16 bits is refused instead of wrapped, neighboring tiles share their edge, every level decodes back to the mosaic within half a step, and a coarse sample equals the fine sample at the same spot.
- **The real build checks itself.** Step 7 above runs on every build, on every tile.
- **A second decoder, in CI.** The pipeline's decoder was written by the same hand as its encoder, so the two could share a mistake. [`client/test/fht1.mjs`](../../../client/test/fht1.mjs) is a decoder written separately in JavaScript from the text of ADR 010. The client test decodes one real tile with it and compares 24 heights with what `sample.json` took straight from the mosaic. Breaking one line of that decoder on purpose made three of its five checks fail.

## What is not done here

- **The whole box.** One run holds its whole area in memory, which is fine for tens of square kilometers and not for 5,904. The [whole-box build](terrain-box.md) cuts the same tiles a cell at a time and is checked against this stage, which stays as the small reference. It came to 30,308 tiles and 3.3 GB.
- **Publishing.** Tiles are written to a local folder. Putting them on the storage host is issue #48.
- **The named gap** comes through as samples marked no data. The whole-box build found it to be one rectangle of 0.32 square kilometers ([whole-box build](terrain-box.md#the-gap-is-smaller-than-surveyed-and-is-somewhere-else)).
