# Benchmark: the files of a conditions snapshot

How should one day's snow be stored for the page? This page is the measurement behind that choice. The decision it led to is [ADR 028](../adr/028-conditions-snapshot-format.md).

- **Measured on:** 2026-12-19
- **Data:** two days of SNODAS ([ADR 006](../adr/006-snow-model.md)). 2026-12-19 is the day of the measurement, early in a season, with 91 cm in the deepest cell of the box. 2023-04-01 is close to the top of the deepest winter on record in the Wasatch, with 4.8 m in the deepest cell. It stands for the largest a snapshot will be.
- **Script:** [`pipeline/bench/bench_snapshot.py`](../../pipeline/bench/bench_snapshot.py)
- **Full tables:** [sizes and errors](../../pipeline/bench/results/snapshot.md), written by the script

## The short version

1. **A day's snow for the whole box is tiny.** One grid of 97 by 247 samples, 500 m apart, is 16 kB for depth on the December day and 22 kB on the record day. All three snow layers together are 26 kB and 44 kB. A terrain tile averages 109 kB.
2. **The terrain tile's packing is the best encoding here too.** Predicting each sample from three neighbours, folding the sign, splitting the bytes and brotli beats plain brotli by 31%, PNG by 29% and JSON by 39% on the record day. The page already has the code that undoes it.
3. **500 m keeps the source to within a centimetre on an ordinary day.** Read back at the centre of each SNODAS cell, the grid is 0.7 cm from the source on average in December and 3 cm on the record day. That is a tenth of the 8 cm by which [SNODAS itself differs from the stations](snodas-against-snotel.md).
4. **Storage will never be what limits how many days are kept.** A year of all three layers at the record day's size is 16 MB, a fifth of one percent of the bucket's cap.

## What was measured

The script reads three products from each day's file: snow depth, snow water, and the day's snowfall as water. For each it works out where every sample of a grid over the box lies in SNODAS's own grid of latitude and longitude, and blends the four cells around it. A cell with no value, over a lake, takes no part. The result is whole numbers in the source's own unit, in 16 bits, with 65,535 for a sample that has no value.

The grid's samples sit on the box's edges and at even steps between, as a terrain tile's do, so 500 m gives 97 columns and 247 rows over the box's 48 by 123 km.

9,095 SNODAS cells have their centre in the box. 29 of them have no value.

## Encodings

One layer of one day at 500 m, in bytes. Raw is 47,918.

| Encoding | Depth, 2026-12-19 | Depth, 2023-04-01 | Water, 2023-04-01 | New snow, 2023-04-01 |
| --- | ---: | ---: | ---: | ---: |
| gzip | 30,289 | 36,150 | 30,461 | 16,870 |
| zstd | 28,249 | 34,860 | 28,728 | 15,229 |
| brotli | 23,679 | 31,099 | 25,426 | 12,839 |
| PNG, 16-bit | 23,120 | 30,157 | 25,525 | 9,706 |
| JSON, then brotli | 27,599 | 35,365 | 29,200 | 13,900 |
| Difference from the sample to the west, then brotli | 20,856 | 24,900 | 21,510 | 8,480 |
| **The terrain tile's packing, then brotli** | **15,911** | **21,513** | **17,436** | **5,386** |

The terrain tile's packing is the one of [ADR 010](../adr/010-tile-addressing-and-encoding.md): each sample is replaced by itself less its west and north neighbours plus the north-west one, the sign is folded so that small differences of either sign are small numbers, and all the low bytes are written before all the high bytes. Snow blended over a grid is smooth in both directions, as ground is, so the same prediction works.

No snow fell in the box on 2026-12-19. That day's new-snow layer is all zeros, and every compressor brings it down to under 130 bytes.

## Spacing

How far apart should the samples be? A SNODAS cell is 704 m wide and 928 m tall here. The table reads each grid back at the centre of every SNODAS cell, blending its four samples as the page will, and compares with that cell's own value. Depth, in millimetres.

| Spacing | Samples | Bytes, 2026-12-19 | Bytes, 2023-04-01 | Mean error, 2026-12-19 | Mean error, 2023-04-01 | Largest error, 2023-04-01 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 250 m | 193 x 493 | 40,367 | 57,982 | 4 | 16 | 239 |
| **500 m** | **97 x 247** | **15,911** | **21,513** | **7** | **30** | **430** |
| 1,000 m | 49 x 124 | 5,180 | 6,661 | 13 | 54 | 764 |
| SNODAS's own cells | 70 x 133 | 8,440 | 10,440 | 0 | 0 | 0 |

- **The error is smoothing, and it is wanted.** The values are blended twice, once onto the grid and once on the screen. A sharp peak in one cell comes out a little lower. ADR 006 asks for the snow to be blended from cell to cell so that the map shows no squares, so some of this is the design and not a loss.
- **At 1,000 m the grid is coarser than the source** from west to east, and it shows: the error doubles.
- **250 m halves an error that is already small** and costs nearly three times the bytes. On the record day the mean error at 500 m is 3 cm on a mean depth of 1.5 m.
- **SNODAS's own cells are the smallest file with no error at all.** They are in latitude and longitude, so the page would have to turn every pixel's place into latitude and longitude to read them. Everything else in Facet is on one grid ([ADR 009](../adr/009-projection-and-grid.md)). The 11 kB a day this would save buys nothing.

## A year

At the record day's sizes, which is the worst case:

| | A day | A year |
| --- | ---: | ---: |
| Depth, water and new snow, the grids | 44 kB | 16 MB |
| Files, a grid and a description for each layer | 6 | 2,190 |
| The cap on the bucket | | 8 GB and 200,000 files |

A year of snow is 0.2% of the storage cap and 1.1% of the file cap. An hourly layer on the same grid, such as wind, would be 24 times that: about 190 MB and 17,520 files a year. So it is the number of files, not their size, that an hourly layer will have to watch.
