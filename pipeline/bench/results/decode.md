# Tile decode times in the browser

Written by `client/bench/decode.mjs`. Do not edit by hand. What the numbers mean is in [the benchmark page](../../../docs/benchmarks/tile-encoding.md).

Milliseconds, the median of 25 runs, for the Mount Baldy tile at three sizes. Measured in Chrome/158.0.8127.88 on Intel(R) Xeon(R) Processor @ 2.30GHz, 4 cores. Times on another machine will differ; the comparison between rows is what carries over.

## Transport

`fetch()` from a server on the same machine to an `ArrayBuffer`. The browser undoes the compression named in `Content-Encoding`. The first row is the same bytes sent uncompressed.

|  | 257 a side | 513 a side | 1025 a side |
| --- | --- | --- | --- |
| none | 1.5 | 2.7 | 8.3 |
| gzip | 1.7 | 3.3 | 11.3 |
| brotli | 2.2 | 5 | 16.3 |
| zstd | 1.5 | 2.6 | 8.3 |

## Gunzip in page code

`DecompressionStream` on bytes already in memory, as the M1 loader does.

|  | 257 a side | 513 a side | 1025 a side |
| --- | --- | --- | --- |
| gzip | 0.7 | 2 | 7.1 |

## Unpack

Page code that reverses the layout and the predictor and writes heights in meters as 32-bit floats, from bytes already in memory.

| Predictor and layout | 257 a side | 513 a side | 1025 a side |
| --- | --- | --- | --- |
| row-u16 | 0.1 | 0.6 | 2.4 |
| row-split | 0.2 | 0.9 | 3.4 |
| row-zigzag | 0.3 | 1.1 | 4.6 |
| plane-u16 | 0.2 | 0.8 | 3.2 |
| plane-split | 0.3 | 1 | 4 |
| plane-zigzag | 0.3 | 1.3 | 5.1 |

## Terrain-RGB PNG

`createImageBitmap`, draw to an `OffscreenCanvas`, read the pixels back and combine the three color bytes. Includes the PNG's own decompression.

|  | 257 a side | 513 a side | 1025 a side |
| --- | --- | --- | --- |
| terrain-rgb | 1.3 | 5 | 19.4 |
