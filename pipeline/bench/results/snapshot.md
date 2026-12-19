# Conditions snapshot sizes

Written by `pipeline/bench/bench_snapshot.py`. Do not edit by hand. What the numbers mean is in [the benchmark page](../../../docs/benchmarks/snapshot-format.md).

Sizes are bytes for one layer of one day over the whole box.

## 2026-12-19

The day's SNODAS file is 16,783,360 bytes.

### Encodings at 500 m

| Layer | raw | gzip | zstd | brotli | differences, brotli | tile packing, brotli | png | json, brotli |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| snow-depth | 47,918 | 30,289 | 28,249 | 23,679 | 20,856 | 15,911 | 23,120 | 27,599 |
| snow-water | 47,918 | 21,992 | 20,190 | 16,489 | 14,948 | 10,432 | 15,227 | 19,146 |
| new-snow | 47,918 | 69 | 19 | 13 | 13 | 13 | 127 | 24 |

### Spacings

Error is the snapshot read back at each source cell's centre, less that cell, in the layer's stored unit.

| Layer | Unit | Largest in source | Spacing, m | Samples | Tile packing, brotli | Mean error | 99th percentile | Largest error |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| snow-depth | 1 mm of snow | 911 | 250 | 193 x 493 | 40,367 | 3.66 | 19.6 | 46.4 |
| snow-depth | 1 mm of snow | 911 | 500 | 97 x 247 | 15,911 | 7.0 | 36.6 | 84.0 |
| snow-depth | 1 mm of snow | 911 | 1000 | 49 x 124 | 5,180 | 12.55 | 66.5 | 178.6 |
| snow-depth | 1 mm of snow | 911 | the source's own cells | 70 x 133 | 8,440 | 0 | 0 | 0 |
| snow-water | 1 mm of water | 272 | 250 | 193 x 493 | 25,135 | 0.97 | 5.7 | 13.6 |
| snow-water | 1 mm of water | 272 | 500 | 97 x 247 | 10,432 | 1.85 | 10.4 | 22.6 |
| snow-water | 1 mm of water | 272 | 1000 | 49 x 124 | 3,674 | 3.32 | 19.1 | 50.0 |
| snow-water | 1 mm of water | 272 | the source's own cells | 70 x 133 | 6,060 | 0 | 0 | 0 |
| new-snow | 0.1 mm of water in 24 h | 0 | 250 | 193 x 493 | 14 | 0.0 | 0.0 | 0.0 |
| new-snow | 0.1 mm of water in 24 h | 0 | 500 | 97 x 247 | 13 | 0.0 | 0.0 | 0.0 |
| new-snow | 0.1 mm of water in 24 h | 0 | 1000 | 49 x 124 | 13 | 0.0 | 0.0 | 0.0 |
| new-snow | 0.1 mm of water in 24 h | 0 | the source's own cells | 70 x 133 | 13 | 0 | 0 | 0 |

## 2023-04-01

The day's SNODAS file is 24,678,400 bytes.

### Encodings at 500 m

| Layer | raw | gzip | zstd | brotli | differences, brotli | tile packing, brotli | png | json, brotli |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| snow-depth | 47,918 | 36,150 | 34,860 | 31,099 | 24,900 | 21,513 | 30,157 | 35,365 |
| snow-water | 47,918 | 30,461 | 28,728 | 25,426 | 21,510 | 17,436 | 25,525 | 29,200 |
| new-snow | 47,918 | 16,870 | 15,229 | 12,839 | 8,480 | 5,386 | 9,706 | 13,900 |

### Spacings

Error is the snapshot read back at each source cell's centre, less that cell, in the layer's stored unit.

| Layer | Unit | Largest in source | Spacing, m | Samples | Tile packing, brotli | Mean error | 99th percentile | Largest error |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| snow-depth | 1 mm of snow | 4,814 | 250 | 193 x 493 | 57,982 | 15.9 | 83.0 | 239.3 |
| snow-depth | 1 mm of snow | 4,814 | 500 | 97 x 247 | 21,513 | 30.2 | 149.6 | 429.7 |
| snow-depth | 1 mm of snow | 4,814 | 1000 | 49 x 124 | 6,661 | 54.48 | 275.8 | 763.8 |
| snow-depth | 1 mm of snow | 4,814 | the source's own cells | 70 x 133 | 10,440 | 0 | 0 | 0 |
| snow-water | 1 mm of water | 2,055 | 250 | 193 x 493 | 45,057 | 6.69 | 35.9 | 128.2 |
| snow-water | 1 mm of water | 2,055 | 500 | 97 x 247 | 17,436 | 12.68 | 65.1 | 231.4 |
| snow-water | 1 mm of water | 2,055 | 1000 | 49 x 124 | 5,613 | 22.84 | 118.5 | 298.9 |
| snow-water | 1 mm of water | 2,055 | the source's own cells | 70 x 133 | 8,992 | 0 | 0 | 0 |
| new-snow | 0.1 mm of water in 24 h | 249 | 250 | 193 x 493 | 16,070 | 0.23 | 1.9 | 7.8 |
| new-snow | 0.1 mm of water in 24 h | 249 | 500 | 97 x 247 | 5,386 | 0.39 | 3.6 | 13.0 |
| new-snow | 0.1 mm of water in 24 h | 249 | 1000 | 49 x 124 | 2,236 | 0.69 | 6.7 | 26.8 |
| new-snow | 0.1 mm of water in 24 h | 249 | the source's own cells | 70 x 133 | 2,994 | 0 | 0 | 0 |
