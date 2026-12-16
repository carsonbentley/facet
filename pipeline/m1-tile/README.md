# M1 tile: Mount Baldy

`cut_tile.py` cuts the one terrain tile that milestone M1 renders: a 1,024 m square of 1 m bare-earth lidar around Mount Baldy, above Alta in upper Little Cottonwood Canyon. It is a one-off. The real terrain pipeline, which tiles the whole range, is M2 (see the [roadmap](../../docs/roadmap.md)).

## Run it

From the repository root:

```sh
python -m venv .venv
.venv/bin/pip install -r pipeline/m1-tile/requirements.txt
.venv/bin/python pipeline/m1-tile/cut_tile.py
```

It takes a few seconds and writes two files to `client/public/tiles/m1-baldy/`, which are committed so the client and the deployed demo can load them:

- `heights.bin`: the heights, about 1.1 MB.
- `manifest.json`: where the tile is, how to decode it, and where it came from.

Running it again writes byte-identical files. Only the part of the source that covers the tile is downloaded, because the USGS file is a cloud-optimized GeoTIFF and can be read in pieces over HTTP.

## The source

| | |
| --- | --- |
| Product | USGS 3D Elevation Program (3DEP) 1 meter DEM, bare earth |
| File | `USGS_1M_12_x44y450_NV_USFSR4_D23.tif` (the URL is in the script and the manifest) |
| Flown | 2023-07-26 to 2023-09-13, so there is no snow on the ground |
| Published | 2026-06-24 |
| Horizontal | NAD83 / UTM zone 12N (EPSG:26912), meters |
| Vertical | NAVD88, meters |
| License | Public domain, courtesy of the U.S. Geological Survey |

Three lidar projects cover this 10 km cell. This one was chosen because it is the newest, was flown in summer, and has no gaps inside the tile. The 2020 statewide project has no data here, and the 2018 project is older.

## The tile

- 1,025 by 1,025 samples, 1 m apart. Row 0 is the north edge and column 0 is the west edge. Each sample is a source pixel center, so nothing is resampled or reprojected.
- North-west sample at easting 445,462.5, northing 4,491,784.5.
- Heights run from 2,874.63 m to 3,374.21 m. The highest sample is the summit of Mount Baldy, listed at 11,068 ft (3,374 m).

## Encoding

Heights are stored as whole centimeters above a base height in unsigned 16-bit integers. Each value is then replaced by its difference from its western neighbor, and the result is gzipped. Neighboring heights are close, so the differences are small and compress well: 1.1 MB, against 3.2 MB for gzipped 32-bit floats.

To decode: gunzip, read little-endian `uint16`, take a running sum along each row (wrapping at 65,536), then `height = base + value * step`. The manifest carries `base` and `step`.

This format is a stopgap for one tile. The format for the full pyramid is its own decision (ADR 010 in the [decision index](../../docs/adr/README.md)). The [tile encoding benchmark](../../docs/benchmarks/tile-encoding.md) measured this format against the alternatives.

## Checks

- The script decodes what it packed and stops if any height is off by more than half a centimeter.
- `client/test/tile.test.mjs` runs in CI. It decodes the committed file with separate JavaScript code and checks it against the manifest: size, hash, height range, summit position, and that neighboring samples never jump by an impossible amount.
- When the tile was cut, 2,000 random samples were read back from the source by map coordinate and compared with the decoded tile. The largest difference was 0.5 cm, which is the rounding step.
