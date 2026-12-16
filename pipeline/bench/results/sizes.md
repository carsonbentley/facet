# Tile encoding sizes

Written by `pipeline/bench/bench_encodings.py`. Do not edit by hand. What the numbers mean is in [the benchmark page](../../../docs/benchmarks/tile-encoding.md).

Sizes are kB (1,000 bytes) for one tile of 1,025 by 1,025 samples at 1 m unless a table says otherwise.

## The sample tiles

| Tile | Ground | Lowest (m) | Highest (m) | Mean slope | Steeper than 35° |
| --- | --- | --- | --- | --- | --- |
| baldy | The M1 tile: Mount Baldy's summit and north face, above Alta | 2,875 | 3,374 | 32° | 40% |
| gentle | The gentlest ground in the file: upper Little Cottonwood east of Alta | 2,721 | 2,975 | 16° | 5% |
| steep | The steepest ground in the file: the ridge south-east of Alta | 2,849 | 3,351 | 36° | 54% |
| canyon | Lower, forested ground on the Big Cottonwood side | 2,347 | 2,644 | 17° | 4% |

## Integer formats at a 1 cm step

Mean of the four tiles. Raw 16-bit data is 2,101 kB.

| Predictor | Layout | gzip 9 | brotli 11 | zstd 19 |
| --- | --- | --- | --- | --- |
| none | u16 | 1,810 | 1,352 | 1,575 |
| none | split | 1,152 | 995 | 1,075 |
| row | u16 | 1,051 | 846 | 921 |
| row | split | 954 | 796 | 880 |
| row | zigzag | 909 | 784 | 848 |
| plane | u16 | 803 | 668 | 719 |
| plane | split | 805 | 754 | 763 |
| plane | zigzag | 658 | 588 | 632 |

## Each tile, for the M1 format and the best one

| Tile | row/u16/gzip (M1) | plane/zigzag/brotli | Saved |
| --- | --- | --- | --- |
| baldy | 1,101 | 594 | 46% |
| gentle | 965 | 545 | 44% |
| steep | 1,169 | 669 | 43% |
| canyon | 970 | 545 | 44% |

## Height step

`plane/zigzag/brotli`, mean of the four tiles. The largest height error is half the step. Slope error is the change in slope, computed from neighboring samples 1 m apart, against the slope of the unrounded source: the root mean square over the four tiles, and the worst single sample. The last column is the most relief one tile can hold in 16 bits.

| Step | Largest height error | kB | Bits per sample | Slope error (RMS) | Slope error (worst) | 16-bit limit |
| --- | --- | --- | --- | --- | --- | --- |
| 1 cm | 0.5 cm | 588 | 4.48 | 0.09° | 0.6° | 655 m |
| 2 cm | 1 cm | 467 | 3.55 | 0.19° | 1.2° | 1,311 m |
| 5 cm | 2.5 cm | 329 | 2.50 | 0.47° | 2.8° | 3,277 m |
| 10 cm | 5 cm | 259 | 1.97 | 0.94° | 5.6° | 6,554 m |

## Other formats

Mean of the four tiles.

| Format | kB | Note |
| --- | --- | --- |
| float32/gzip | 3,051 |  |
| float32-shuffled/gzip | 1,872 |  |
| float32/brotli | 2,162 |  |
| float32-shuffled/brotli | 1,696 |  |
| float32/zstd | 2,622 |  |
| float32-shuffled/zstd | 1,702 |  |
| png-gray16/1cm | 1,091 |  |
| png-terrain-rgb/1cm | 1,161 |  |
| png-terrain-rgb/10cm-mapbox | 486 |  |
| lerc/0.5cm | 1,304 |  |
| lerc/2.5cm | 999 |  |
| lerc/5cm | 869 |  |
| quantized-mesh/0.25m (gzip) | 864 | 73,616 triangles |
| quantized-mesh/0.5m (gzip) | 399 | 34,350 triangles |
| quantized-mesh/1m (gzip) | 170 | 15,014 triangles |
| quantized-mesh/2m (gzip) | 69 | 5,934 triangles |

## Tile size

The 2,049 m square around Mount Baldy at 1 m, cut into tiles that share their edge samples. 1 cm step, `plane/zigzag/brotli` beside `row/u16/gzip`.

| Samples a side | Tiles | Mean kB per tile | Total kB | Bits per sample | Total kB (M1 format) | Most relief in one tile |
| --- | --- | --- | --- | --- | --- | --- |
| 257 | 64 | 36 | 2,315 | 4.38 | 4,150 | 258 m |
| 513 | 16 | 143 | 2,291 | 4.35 | 4,177 | 372 m |
| 1025 | 4 | 570 | 2,279 | 4.34 | 4,249 | 500 m |

## Pyramid level

The same square thinned to coarser spacing by keeping every second, fourth and eighth sample, cut into tiles of 257. `plane/zigzag/brotli`.

| Spacing | Step | Tiles | Mean kB per tile | Bits per sample | Most relief in one tile |
| --- | --- | --- | --- | --- | --- |
| 1 m | 1 cm | 64 | 36 | 4.38 | 258 m |
| 1 m | 5 cm | 64 | 20 | 2.43 | 258 m |
| 2 m | 1 cm | 16 | 50 | 6.01 | 372 m |
| 2 m | 5 cm | 16 | 31 | 3.75 | 372 m |
| 4 m | 1 cm | 4 | 61 | 7.41 | 499 m |
| 4 m | 5 cm | 4 | 41 | 5.02 | 499 m |
| 8 m | 1 cm | 1 | 72 | 8.73 | 644 m |
| 8 m | 5 cm | 1 | 52 | 6.27 | 644 m |
