# Benchmark: tile encoding and tile size

How should one terrain tile be stored? This page is the measurement behind that choice. The decision itself is ADR 010 in the [decision index](../adr/README.md), and it is Carson's to make.

- **Measured on:** 2026-12-16
- **Data:** USGS 3DEP 1 m bare-earth lidar around Alta, the same file the M1 tile was cut from
- **Scripts:** [`pipeline/bench/bench_encodings.py`](../../pipeline/bench/bench_encodings.py) for sizes and errors, [`client/bench/decode.mjs`](../../client/bench/decode.mjs) for decode time in a browser
- **Full tables:** [sizes](../../pipeline/bench/results/sizes.md) and [decode times](../../pipeline/bench/results/decode.md), written by the scripts

## The short version

1. **A better predictor makes tiles 44% smaller with no change in accuracy.** The M1 format takes 1,051 kB for a tile of 1,025 by 1,025 samples. Predicting each sample from three neighbors, folding the sign, splitting the bytes and using brotli takes 588 kB for exactly the same heights.
2. **The height step is the other big lever.** Going from a 1 cm step to 2 cm saves 21%, and to 5 cm saves 44%. The cost is noise in the slope computed from the heights: 0.09 degrees at 1 cm, 0.19 at 2 cm, 0.47 at 5 cm (root mean square).
3. **Tile size does not change storage.** Tiles of 257, 513 and 1025 samples all cost about 4.4 bits per sample. Tile size should be chosen for streaming and level of detail, not for bytes.
4. **Decode time does not separate the candidates.** Every one decodes in under 25 ms for the largest tile on a slow machine. Size is what differs.
5. **The formats other projects use are worse here.** PNG, LERC, 32-bit floats and quantized meshes are each larger, less accurate, or need a decoder the client would have to ship.

## What was measured

Four sample tiles of 1,025 by 1,025 samples at 1 m were cut from the source, chosen from a per-kilometer slope survey to cover the range of ground in the file.

| Tile | Ground | Relief | Mean slope | Steeper than 35° |
| --- | --- | --- | --- | --- |
| baldy | The M1 tile: Mount Baldy's summit and north face | 500 m | 32° | 40% |
| gentle | The gentlest ground in the file, east of Alta | 254 m | 16° | 5% |
| steep | The steepest ground in the file, the ridge south-east of Alta | 502 m | 36° | 54% |
| canyon | Lower, forested ground on the Big Cottonwood side | 297 m | 17° | 4% |

Sizes are in kB (1,000 bytes) and are the mean of the four tiles unless stated. Every integer format was decoded again and had to give back exactly the stored values, in the Python script and again in the browser.

## How a tile becomes bytes

A heightmap format is four choices stacked on each other.

1. **Step.** Heights are rounded to whole steps above a base height and held in 16-bit integers. The largest error is half a step.
2. **Predictor.** Neighboring heights are close, so storing the difference from a guess gives small numbers. `row` guesses the sample to the west (what M1 does). `plane` guesses west + north - north-west, which is exact wherever the ground is a flat tilted plane, so what is left is only the curvature and the noise.
3. **Layout.** How 16-bit numbers become bytes. `u16` writes them one after another. `split` writes all the low bytes and then all the high bytes, so the high bytes, which are nearly all the same, sit together. `zigzag` first folds negative numbers in with positive ones (0, -1, 1, -2 become 0, 1, 2, 3), so a small value of either sign has a zero high byte, then splits.
4. **Compressor.** gzip, brotli or zstd over the result.

Decoding runs the same steps backwards. For `plane` that is one running sum along each row and then one down each column, which is a single pass over the tile.

## Predictor, layout and compressor

At a 1 cm step. Raw 16-bit data is 2,101 kB.

| Predictor | Layout | gzip 9 | brotli 11 | zstd 19 |
| --- | --- | --- | --- | --- |
| none | u16 | 1,810 | 1,352 | 1,575 |
| none | split | 1,152 | 995 | 1,075 |
| row | u16 (the M1 format) | **1,051** | 846 | 921 |
| row | split | 954 | 796 | 880 |
| row | zigzag | 909 | 784 | 848 |
| plane | u16 | 803 | 668 | 719 |
| plane | split | 805 | 754 | 763 |
| plane | zigzag | 658 | **588** | 632 |

- The predictor matters most. `plane` beats `row` by about a quarter under every compressor.
- `zigzag` is what makes splitting the bytes pay off. Without it, a small negative number has a high byte of 255 and a small positive one has 0, and the high bytes stop being uniform.
- Brotli is about 11% smaller than gzip and 7% smaller than zstd on the best layout.
- The saving against the M1 format is steady across kinds of ground: 46% on baldy, 44% on gentle, 43% on steep, 44% on canyon.

## Height step

`plane`, `zigzag`, brotli. Slope error is the change in slope, computed from neighboring samples 1 m apart, against the slope of the unrounded source.

| Step | Largest height error | kB | Bits per sample | Slope error (RMS) | Slope error (worst sample) | Most relief a tile can hold |
| --- | --- | --- | --- | --- | --- | --- |
| 1 cm | 0.5 cm | 588 | 4.48 | 0.09° | 0.6° | 655 m |
| 2 cm | 1 cm | 467 | 3.55 | 0.19° | 1.2° | 1,311 m |
| 5 cm | 2.5 cm | 329 | 2.50 | 0.47° | 2.8° | 3,277 m |
| 10 cm | 5 cm | 259 | 1.97 | 0.94° | 5.6° | 6,554 m |

Three things bear on the choice.

- **The survey itself is not good to a centimeter.** The 3DEP specification for this quality of lidar asks for a vertical error of 10 cm or better, root mean square ([USGS quality levels](https://www.usgs.gov/3d-elevation-program/topographic-data-quality-levels-qls)). A 1 cm step stores detail the survey does not claim. That figure is for absolute height, though. Neighboring samples agree with each other much better than that, and slope is computed from neighbors, which is why the slope columns are the ones to read.
- **Facet draws slope bands.** The M4 layers split the terrain at 30, 35 and 45 degrees. A step of 5 cm moves a sample's slope by half a degree on average and by nearly 3 degrees at worst, which will speckle the edges of those bands. At 2 cm the average is under 0.2 degrees.
- **16 bits put a ceiling on relief.** A tile cannot span more height than 65,535 steps. At 1 cm that is 655 m. The Mount Baldy tile already spans 500 m in one kilometer, and bigger faces in the range will go over. Coarse pyramid levels cover whole mountains and certainly will. So either the step is allowed to differ by pyramid level, stated in the manifest, or it is 5 cm everywhere, which holds 3,277 m and covers any tile the Wasatch can produce.

## Tile size

A square of 2,049 m around Mount Baldy at 1 m, cut into tiles that share their edge samples. 1 cm step.

| Samples a side | Tiles | Mean kB per tile | Total kB | Bits per sample | Most relief in one tile |
| --- | --- | --- | --- | --- | --- |
| 257 | 64 | 36 | 2,315 | 4.38 | 258 m |
| 513 | 16 | 143 | 2,291 | 4.35 | 372 m |
| 1025 | 4 | 570 | 2,279 | 4.34 | 500 m |

The totals are within 2% of each other. Small tiles pay a little for their shared edges and for the compressor starting cold, and that is all. So tile size is a streaming question:

- **257** gives 16 times as many files and requests as 1025 for the same ground, and the finest control over what is loaded. A tile is 36 kB and decodes in about 1 ms.
- **1025** gives the fewest files. A tile is 570 kB and about a million samples, which is a lot to fetch and upload to the GPU for a hillside the camera may only glance at.
- **513** sits between: 143 kB, about 4 ms to decode.

At about 0.55 MB per square kilometer for the 1 m level (1 cm step), 1,000 square kilometers of lidar is roughly 0.55 GB, whatever the tile size.

## Pyramid levels

The same square thinned to coarser spacing by keeping every second, fourth and eighth sample, in tiles of 257.

| Spacing | Step | Tiles | Mean kB per tile | Bits per sample | Most relief in one tile |
| --- | --- | --- | --- | --- | --- |
| 1 m | 1 cm | 64 | 36 | 4.38 | 258 m |
| 2 m | 1 cm | 16 | 50 | 6.01 | 372 m |
| 4 m | 1 cm | 4 | 61 | 7.41 | 499 m |
| 8 m | 1 cm | 1 | 72 | 8.73 | 644 m |
| 1 m | 5 cm | 64 | 20 | 2.43 | 258 m |
| 2 m | 5 cm | 16 | 31 | 3.75 | 372 m |
| 4 m | 5 cm | 4 | 41 | 5.02 | 499 m |
| 8 m | 5 cm | 1 | 52 | 6.27 | 644 m |

- Coarser levels cost more bits per sample, because samples further apart differ more. There are a quarter as many samples at each level, so the levels above 1 m add about 50% to the 1 m level, where a pyramid of equally compressible levels would add 33%.
- Relief per tile grows with every level. The single 8 m tile spans 644 m, 11 m short of the 1 cm ceiling, in a square only 2 km wide. This is the measurement behind the point about the step above.
- How coarse levels are made (keeping samples, as here, or averaging) is a pipeline question for issue #47 and was not compared.

## Decode time in the browser

Median of 25 runs in headless Chrome 158 on a 4-core 2.3 GHz Xeon cloud machine, in milliseconds. A laptop will be faster. The comparison between rows is what carries over.

| Step in the decode | 257 a side | 513 a side | 1025 a side |
| --- | --- | --- | --- |
| `fetch()` of uncompressed bytes (baseline) | 1.5 | 2.7 | 8.3 |
| `fetch()` with `Content-Encoding: gzip` | 1.7 | 3.3 | 11.3 |
| `fetch()` with `Content-Encoding: br` | 2.2 | 5.0 | 16.3 |
| `fetch()` with `Content-Encoding: zstd` | 1.5 | 2.6 | 8.3 |
| Gunzip in page code (`DecompressionStream`) | 0.7 | 2.0 | 7.1 |
| Unpack `row`, `u16` (the M1 format) | 0.1 | 0.6 | 2.4 |
| Unpack `plane`, `zigzag` | 0.3 | 1.3 | 5.1 |
| Terrain-RGB PNG through the image decoder and a canvas | 1.3 | 5.0 | 19.4 |

- For the largest tile, brotli costs 8 ms over sending the bytes uncompressed, gzip 3 ms, and zstd nothing measurable. The best format's full decode (brotli, then unpack) is about 13 ms of work for a million samples, and about 1 ms for a tile of 257.
- **Who decompresses matters more than how fast.** When the server names the compression in the `Content-Encoding` header, the browser's network code undoes it off the main thread, and the client needs no code for it. In page code, `DecompressionStream` in this Chrome offers gzip and deflate only. Brotli or zstd in page code would mean shipping a decoder library.
- So brotli depends on the storage host sending a stored `Content-Encoding: br`. Cloudflare says R2 keeps and serves the header, and can also decompress on the way out for clients that do not accept the encoding ([Cloudflare community thread](https://community.cloudflare.com/t/does-r2-respects-content-encoding/426127)). This has to be checked against the real bucket in issue #48. If it does not hold, gzip inside the file is the fallback and costs 12% more bytes (658 kB against 588 kB).
- Every browser that has WebGPU accepts brotli. Zstd as a content encoding is newer and was not checked across browsers.

## Other formats

| Format | kB | Height error | Why not |
| --- | --- | --- | --- |
| 32-bit floats, byte-shuffled, brotli | 1,696 | none | Three times the size, to keep precision the survey does not have |
| PNG, 16-bit gray, 1 cm | 1,091 | 0.5 cm | Same size as M1. A canvas hands back 8 bits per channel, so reading it needs a PNG decoder in page code |
| PNG, Terrain-RGB, 1 cm | 1,161 | 0.5 cm | Larger, and the slowest to decode |
| PNG, Terrain-RGB, Mapbox's 10 cm layout | 486 | 5 cm | The integer format at the same 10 cm step is 259 kB |
| LERC, same error as a 1 cm step | 1,304 | 0.5 cm | Larger than M1, and needs its decoder shipped as a library |
| LERC, same error as a 10 cm step | 869 | 5 cm | As above |
| Quantized mesh, 0.25 m error, gzip | 864 | 25 cm | Larger than the integer format while 50 times less accurate |
| Quantized mesh, 1 m error, gzip | 170 | 1 m | Small, but see below |

A quantized mesh stores triangles, not samples: 15,000 triangles at a 1 m error against the two million a full grid of 1,025 makes. That is the right trade for a globe viewer that only draws terrain. Facet computes slope, aspect and shadows from the samples themselves ([ADR 005](../adr/005-terrain-source-and-pipeline.md)), and a mesh simplified to within a meter has smoothed over the short steep pitches those layers exist to show. The mesh error given is the bound the mesher works to; it was not measured again here, and mesh decode time was not measured.

## What this points to

These are the benchmark's leanings, for ADR 010 to accept or reject.

- **Encoding:** `plane` predictor, `zigzag` layout, 16-bit, compressed with brotli and served with `Content-Encoding: br`, with gzip inside the file as the fallback if the host will not serve the header.
- **Step:** stated per pyramid level in the manifest. 2 cm at the 1 m level is the balance point: 21% smaller than 1 cm, slope noise under 0.2 degrees, and room for 1,311 m of relief in a tile.
- **Tile size:** 513, on streaming grounds, since bytes do not decide it.

## Limits of this benchmark

- All four tiles come from one lidar project in one 10 km cell, at 2,300 to 3,400 m. Valley floors, the foothills and the lidar of other projects (some at 0.5 m) were not sampled. The pipeline should report bytes per tile for the whole range when it runs (issue #47).
- Compression time was not recorded. Brotli at its highest setting takes a few seconds per large tile, which is fine for a pipeline that runs rarely.
- Decode times are from one machine and one browser, over the loopback network. They show relative cost, not what a visitor on a phone will see.
- Only lossless coding of the rounded heights was tried for the integer formats. Lossy transforms were left out because the layers need exact, reproducible samples.

## Run it again

```sh
python -m venv .venv
.venv/bin/pip install -r pipeline/bench/requirements.txt
.venv/bin/python pipeline/bench/bench_encodings.py

cd client
npm ci
node bench/decode.mjs
```

The first script takes a few minutes and writes the same sizes every time. The second takes under a minute, and its times vary by a few percent from run to run.
