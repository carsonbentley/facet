# Pyramid stage

The second stage of the terrain pipeline: it cuts a [mosaic](../mosaic/README.md) into the tile pyramid of [ADR 010](../../docs/adr/010-tile-addressing-and-encoding.md) and writes the manifest the client reads. How it works and what it measured are in [the pyramid page](../../docs/architecture/pipelines/terrain-pyramid.md).

| File | What it is |
| --- | --- |
| `pyramid.py` | The command. Builds the mosaic for an area, cuts every level, compresses, writes the manifest, then reads every tile back and compares it with the mosaic |
| `codec.py` | The FHT1 tile encoding and its decoder, with no file reading in it |
| `grid.py` | Tile addressing: which tiles an area touches at each level, and what each one holds |
| `test_codec.py`, `test_grid.py` | Tests for both. They run in CI |
| [`results/alta-seam/`](results/alta-seam/manifest.json) | The manifest from the test area, one real tile, and `sample.json`, which says what that tile must decode to |
| `data/` | Output. Ignored by git |

## Run it

From the repository root:

```sh
python -m venv .venv
.venv/bin/pip install -r pipeline/pyramid/requirements.txt
.venv/bin/python pipeline/pyramid/pyramid.py
.venv/bin/python -m pytest pipeline/pyramid
```

With no arguments it builds the test area at Alta into `data/terrain/dev/` in about a minute, nearly all of it brotli at its highest setting. It needs a network connection, because the mosaic stage reads the USGS files directly. Name another area with `--west`, `--south`, `--east` and `--north` in UTM meters, the version folder with `--version`, and the place in words with `--title`.

`--compression gzip` writes gzip files for a host that cannot send `Content-Encoding: br`. The copy the page serves from GitHub Pages is built that way, into `client/public/tiles/alta-dev/`. See [the pyramid page](../../docs/architecture/pipelines/terrain-pyramid.md#the-copy-the-page-serves).

The area is widened to whole level 0 tiles before anything is read, so a tile is never cut from half an answer.

## The files in `results/`

`manifest.json` and `sample.json` are copies of what the command wrote, and `5/1/5.bin` is one tile from the same run. The client test [`client/test/terrain-tile.test.mjs`](../../client/test/terrain-tile.test.mjs) decodes that tile with a decoder written separately in JavaScript and compares it with the heights `sample.json` took from the mosaic. Rerun the command and copy the three files again whenever the encoding or the manifest changes.
