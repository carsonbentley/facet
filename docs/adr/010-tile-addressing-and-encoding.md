# ADR 010: Tile addressing and encoding

- **Status:** Accepted
- **Date:** 2026-12-16
- **Needed by:** M2

## Context

The terrain pipeline ([ADR 005](005-terrain-source-and-pipeline.md)) has to write the whole range as static files a browser fetches with plain HTTP ([ADR 003](003-static-hosting-scheduled-jobs.md)). The range is far too large to send whole, so it is cut into tiles at several levels of detail, and the client fetches the ones the camera needs. This record fixes what a tile is: how tiles are named, how many samples one holds, how neighbors meet, how the heights are packed, and what the manifest says.

The format is the contract between the pipeline and the renderer. Every later stage reads it: level-of-detail streaming at M3, the slope and aspect layers at M4, shadows at M7. Changing it later means rebuilding and republishing every tile and changing the loader, so it is decided before the pipeline writes its first pyramid.

Constraints from earlier decisions:

- **One grid.** All data is in NAD83 / UTM zone 12 north, in meters, aligned with the 1 m source lidar ([ADR 009](009-projection-and-grid.md)). Web Mercator tile numbering does not apply.
- **Samples are measurements.** Facet computes slope, aspect and shadows from the heights, so the format must keep real samples on a regular grid, and decoding must give the same values on every machine.
- **No decoder libraries.** The client is hand-written ([ADR 002](002-raw-webgpu-typescript-wgsl.md)). A format that needs a WebAssembly decoder shipped with the page costs more than it saves.
- **Storage is Cloudflare R2** ([ADR 018](018-storage-and-compute-host.md)), an object store with no code of its own between the file and the browser.

The choices were measured on real lidar around Alta in the [tile encoding benchmark](../benchmarks/tile-encoding.md). Its main findings:

- Predicting each sample from three neighbors makes a tile 44% smaller than the M1 format at the same accuracy.
- Tile size does not change storage: 257, 513 and 1025 samples a side all cost about 4.4 bits per sample at a 1 cm step.
- A coarser height step saves bytes and adds noise to slope: 0.09 degrees at 1 cm, 0.19 at 2 cm, 0.47 at 5 cm (root mean square).
- 16 bits hold 65,535 steps, so the step also caps how much relief one tile can span: 655 m at 1 cm, 1,311 m at 2 cm, 3,277 m at 5 cm.
- Every candidate decodes in a few milliseconds. Brotli can only be undone by the browser's network code, through the `Content-Encoding` header, not by page code.

## Options considered

**Format family**

1. **Regular heightmap tiles in the project's own packing.** Costs a decoder of a few dozen lines and a pipeline stage. Smallest files measured, exact samples.
2. **PNG, as 16-bit gray or Terrain-RGB.** Decoded by the browser's image code. 1.9 times the size at the same step, and a canvas returns 8 bits per channel, so 16-bit PNG needs its own decoder anyway.
3. **LERC.** A raster format built for elevation. Larger than the M1 format at the same error, and needs its decoder shipped as a library.
4. **Quantized mesh.** Triangles instead of samples. Very small at errors of a meter, but larger than option 1 once the error is 25 cm, and the layers cannot be computed from a simplified mesh.

**Height step**, within option 1

1. **1 cm.** Least slope noise. Only 655 m of relief per tile, which large faces exceed even at the finest level.
2. **2 cm at the finest level, coarser above.** 21% smaller than 1 cm, slope noise under 0.2 degrees, 1,311 m of relief.
3. **5 cm everywhere.** 44% smaller and one step for every level. Slope noise of about half a degree, enough to speckle the edges of the 30, 35 and 45 degree bands.

**Tile size**, within option 1

1. **257 samples a side.** Finest control over what is loaded, 16 times as many files as 1025.
2. **513.** About 115 kB at the finest level, about 4 ms to decode.
3. **1025.** Fewest files, but each is a million samples to fetch and upload for ground the camera may only glance at.

## Decision

Terrain is published as a quadtree pyramid of regular heightmap tiles, 513 samples a side, in the project's own packing: 16-bit heights at a 2 cm step at the finest level, a three-neighbor predictor, and brotli applied by the storage host's `Content-Encoding`.

Carson made this choice on 2026-12-16, from the benchmark.

### Addressing

- **Levels.** Level 0 is the finest, with samples 1 m apart. Each level above doubles the spacing: level `L` has samples `2^L` meters apart, and a tile there covers a square `512 * 2^L` meters on a side.
- **Origin.** The manifest gives one origin, the north-west corner of the pyramid, placed on a source sample (a pixel center of the 1 m lidar) so that no level-0 sample is resampled.
- **Tile address.** A tile is `(level, column, row)`. Column counts east from the origin and row counts south, in units of that level's tile width. The four children of `(L, c, r)` are `(L-1, 2c, 2r)`, `(L-1, 2c+1, 2r)`, `(L-1, 2c, 2r+1)` and `(L-1, 2c+1, 2r+1)`.
- **File name.** `terrain/<version>/<level>/<column>/<row>.bin`, under a version folder that is never overwritten.
- **Shared edges.** A tile has 513 samples for 512 cells. Its last column is its eastern neighbor's first, and its last row is its southern neighbor's first, with identical values. Meshes built from neighboring tiles of one level therefore meet with no gap.
- **Nested samples.** Every sample position at level `L+1` is also a sample position at level `L`. How the coarser value is computed (kept or filtered) is the pipeline's choice, recorded in the manifest.
- **Missing ground.** A tile with no data at all is not written, and the manifest lists which tiles exist. Inside a tile, the stored value 65,535 means "no data here".

### Encoding

A tile file is a 16-byte header followed by the packed heights.

| Bytes | Field |
| --- | --- |
| 0 to 3 | The ASCII letters `FHT1` |
| 4 to 7 | `base`: 32-bit float, little-endian, meters. A whole number at or below the tile's lowest height |
| 8 to 11 | `step`: 32-bit float, little-endian, meters per stored unit |
| 12 to 13 | Samples a side: unsigned 16-bit, little-endian. 513 |
| 14 to 15 | Reserved, zero |

The heights are packed in four steps:

1. **Round.** `stored = round((height - base) / step)`, a whole number from 0 to 65,534. Rows run north to south and samples in a row run west to east.
2. **Predict.** Each value is replaced by `value - west - north + northwest`, where a neighbor outside the tile counts as zero. Arithmetic wraps at 65,536.
3. **Fold.** Each result is read as a signed 16-bit number `n` and replaced by `(n << 1) ^ (n >> 15)`, so small values of either sign become small unsigned ones.
4. **Split.** All the low bytes are written, then all the high bytes.

To decode: join the bytes, unfold, take a running sum along each row and then down each column, wrapping at 65,536, and compute `height = base + stored * step`.

The step depends on the level and is stated in the manifest and in each tile's header:

| Levels | Step | Largest height error | Most relief in one tile |
| --- | --- | --- | --- |
| 0 and 1 | 2 cm | 1 cm | 1,310 m |
| 2 and above | 5 cm | 2.5 cm | 3,276 m |

The pipeline stops with an error if a tile's relief does not fit its level's step. It never clips a height.

### Compression

Tile files are compressed with brotli at its highest setting when they are built, and stored with `Content-Encoding: br`. The browser undoes it before page code sees the bytes. If the storage host turns out not to serve the header as stored, the fallback is gzip, undone in page code with `DecompressionStream`, at a measured cost of 12% more bytes. The packing above is the same either way.

### Manifest

One JSON file per version, `terrain/<version>/manifest.json`, states everything a client needs before it fetches a tile: the coordinate system, the origin, the tile size, each level's spacing and step and which tiles exist there, how coarser levels were made, the encoding's name, and the source survey for each part of the range. Its exact fields are settled with the code that writes it (issue #47).

## Consequences

- **Easier:** the loader is a fetch and one pass over the bytes, with no library. A tile's address says where it is on the ground without a lookup. A tile is self-describing, because its header carries the base and the step. Storage for the finest level comes to roughly 0.45 MB per square kilometer.
- **Harder:** the format is the project's own, so nothing else reads it. A small reference decoder in the pipeline and one in the client must agree, and the test that compares them (as the M1 tile test does) has to stay.
- **The M1 tile is not in this format.** It keeps its stopgap packing until the client loads from the pyramid, at which point the M1 loader and its tile are replaced. (Done on 2026-12-16: both were removed.)
- **Slope at a tile edge** needs a sample from the neighboring tile to be computed the same way as in the interior. The shared edge gives one side of it. The layer code at M4 decides whether to fetch the neighbor or accept a one-sided difference on the last row and column.
- **Two steps, not one.** The client must read the step per level, and a height at level 2 can differ from the same point at level 1 by up to 3.5 cm from rounding alone. That is far below what is visible at those distances.
- **Depends on the host for brotli.** This is checked against the real bucket in issue #48, with the gzip fallback ready.
- **Tile size is fixed for the pyramid.** 513 sets how much is fetched per request and how fine level-of-detail selection can be. If M3 shows that 513 loads too much per step or too many files, the pyramid can be rebuilt at another size under a new version folder without changing the packing.
- **Revisit if** real coverage shows tiles whose relief does not fit their step, if slope bands at the finest level show speckle that a 1 cm step would remove, or if a second consumer needs a standard format, in which case an export can be added beside this one.
