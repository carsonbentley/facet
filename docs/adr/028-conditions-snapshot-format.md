# ADR 028: What a conditions snapshot holds, and how many are kept

- **Status:** Accepted
- **Date:** 2026-12-19
- **Needed by:** M6

## Context

[ADR 014](014-time-model.md) says how a moment of conditions is named and listed: a folder that never changes, named by the UTC time it is for, and one index that lists the folders. It left open what is in the folder. [ADR 006](006-snow-model.md) says where the first conditions come from: the SNODAS daily snow grid. The job that publishes them ([issue 137](https://github.com/carsonbentley/facet/issues/137)) and the layer that draws them ([issue 138](https://github.com/carsonbentley/facet/issues/138)) both need the files settled first.

The forces:

- **The snow is known to about a kilometre.** A SNODAS cell is 704 m by 928 m here, and 9,095 of them have their centre in the box. The terrain is cut into 30,310 tiles that go down to 1 m. Whatever is published must not pretend to more than the source knows.
- **Every file is paid for three ways.** The bucket is capped at 8 GB and 200,000 files, each upload is counted against a monthly allowance of writes, and every file the page fetches is one of the Worker's 100,000 free requests a day ([the free-tier budget](../architecture/pipelines/free-tier-budget.md)).
- **The slider moves through many snapshots.** A visitor who drags it across a month looks at thirty of them in a few seconds. Each should be one small request.
- **Layers draw through one contract.** A layer is a piece of shader that is handed the ground at a pixel and returns a color ([ADR 012](012-layer-plug-in-contract.md)). Until now a layer's own data has been a picture for each tile.
- **The scheduled jobs delete nothing.** That is a rule of the budget: a job that can delete can delete the terrain, and making room is a decision for a person.

The sizes below were [measured on two real days](../benchmarks/snapshot-format.md): 2026-12-19, and 2023-04-01, near the top of the deepest winter on record, which stands for the largest a snapshot will be.

## Options considered

1. **One small grid for the whole box, on the terrain's own grid.** The job blends the source onto samples 500 m apart in UTM, 97 columns by 247 rows, and publishes one file for each layer. The page keeps it as one small texture and reads it by a pixel's place on the map. 16 to 22 kB for a day's depth. One request for each snapshot looked at.
2. **A picture for each terrain tile.** What the layer contract already does for runs. The same kilometre-wide numbers would be cut 30,310 ways: one layer a day would use up the month's million free writes by itself, and the slider would fetch a new file for every tile on screen at every step. It adds no knowledge.
3. **SNODAS's own cells, as they come.** The 70 by 133 cells of latitude and longitude that cover the box, untouched. The smallest file, 8 to 10 kB, and nothing is blended by the job. The page would have to turn every pixel's place into latitude and longitude, and would hold a second grid beside the one everything else uses ([ADR 009](009-projection-and-grid.md)). The next source, with other cells, would need its own arithmetic on the page.
4. **A finished picture, colored by the job.** A PNG the page lays over the box. Any browser can show it with no decoder. The colors and the legend would be fixed in the pipeline, and the numbers gone: the page could not say "74 cm here", and the score of M8 could not read depth from it.

For how the grid is written to a file, the benchmark compared raw numbers, gzip, zstd, brotli, PNG, JSON and the packing of a terrain tile. For how many are kept, the choice is between keeping every day, keeping a fixed number of days, and thinning old days out.

## Decision

A snapshot is one small grid over the whole box, on the terrain's own grid (option 1), packed as a terrain tile is. Every daily snapshot is kept, and no job deletes one.

**The grid.** Its samples lie on the box's edges and every 500 m between, in UTM 12N: 97 columns from west to east and 247 rows from north to south, 23,959 samples. The job works out where each sample lies in the source's grid and blends the four source cells around it. A source cell with no value takes no part. A sample with no valued cell around it has no value.

**Two files in the folder.** For example in `conditions/snow-depth/2026/12/19/0600/`:

- `grid.bin` is all the page needs to draw the layer. Eight bytes of header, then the samples:

      bytes 0-3   the ASCII letters FCG1
      bytes 4-5   columns: uint16, little-endian
      bytes 6-7   rows: uint16, little-endian

  Each sample is a whole number from 0 to 65,534, and 65,535 means no value. The samples are packed exactly as a terrain tile's are ([ADR 010](010-tile-addressing-and-encoding.md)): each less its west and north neighbours plus the north-west one, the sign folded, all the low bytes and then all the high bytes. The file is compressed with brotli and served with `Content-Encoding: br`.
- `snapshot.json` describes it, in a format named `facet-conditions-snapshot/1`: the layer, the three times of ADR 014, the grid's place and spacing, the unit, the least and greatest value, the source file it was made from and how that source asks to be cited. For snow depth it also holds the day's comparison with each SNOTEL site that ADR 006 asks for. The page reads it only when someone asks for that detail.

**The grid always spans the box, and a layer's name fixes its unit.** So the page needs nothing but `grid.bin`: the header gives the columns and rows, and the spacing follows from the box. A different unit is a different layer name. The index of ADR 014 is unchanged.

**The first three layers,** each a snapshot a day for 06:00 UTC, in SNODAS's own units so that nothing is rounded twice:

| Layer | A stored unit is | Largest on the record day |
| --- | --- | ---: |
| `snow-depth` | 1 mm of snow | 4,814 |
| `snow-water` | 1 mm of water | 2,055 |
| `new-snow` | 0.1 mm of water fallen as snow in 24 hours | 249 |

**How the page puts it on the ground.** The layer contract gains a second kind of data beside a picture for each tile: a grid for the whole box at one moment. The page unpacks `grid.bin` with the code that unpacks a tile, and keeps it as one texture of 16-bit whole numbers, 48 kB on the graphics card. The layer's piece of shader finds the pixel's place in the box, reads the four samples around it and blends them itself, leaving out any that has no value. Nothing is blended between two moments. The last few grids looked at are kept, so dragging the slider back costs nothing.

**How many are kept.** Every daily snapshot, from the first run on. All three snow layers are 26 kB on the December day and 44 kB on the record day. A year at the larger figure is 16 MB and 2,190 files: 0.2% of the bucket's storage cap and 1.1% of its file cap.

**A ceiling for conditions as a whole.** Everything under `conditions/` may come to 500 MB and 30,000 files. The conditions job checks before it publishes, and when either would be passed it publishes nothing more and fails loudly. The daily snow layers alone would take thirteen years to reach it.

**Nothing is deleted by a job.** A corrected snapshot leaves its old folder in place (ADR 014), and a run that dies leaves files the index does not name. Both are a few kilobytes and both stay. Cleaning up is done by a person, with a script that lists the folders under `conditions/` that the index does not point at and deletes them once they have been out of the index for a day, so that no page with an old copy of the index is pointed at a file that has gone.

Carson asked on 2026-12-17 that the project never pass the free plan, and on 2026-12-16 that data be kept from the start. The grid, its spacing, the file format, the ceiling and the rule that cleaning up is done by hand were filled in when this record was written.

## Consequences

- **The conditions job is small.** One download of 17 MB, three grids cut and blended, six small files and the index. Each run costs about fifty of the month's million write operations, most of them the upload guard listing the bucket.
- **A visit costs two requests for snow, and the slider one more for each day it stops on.** The index, then one grid. A visitor who looks at every day of a season fetches about 5 MB, once, and the browser keeps it for good.
- **One decoder.** The page's tile code learns to read a second header. There is no PNG, no JSON grid and no new library.
- **The map shows SNODAS a little smoothed.** The source is blended once by the job and once on the screen. Read back at the centre of each source cell, the grid is 0.7 cm from the source on average on the December day and 3 cm on the record day, against the 8 cm by which SNODAS differed from the stations. The worst single cell on the record day was 43 cm off, where the deepest held 4.8 m. The page never claims a value for one cell; the legend says the snow is known to about a kilometre.
- **The layer contract changes.** A layer could have a picture for each tile; now it can have a grid for the box instead. That is new code in the renderer, written once and used by every conditions layer after snow. A layer whose data really is finer than the box grid, such as the runs, keeps its pictures.
- **A phone pays almost nothing.** 48 kB a grid on the graphics card, where one terrain tile takes 2.77 MB.
- **An hourly layer will not fit the same rule.** Wind on this grid would be about 190 MB and 17,520 files a year, and the ceiling's 30,000 files would stop it in its second winter. The leaning is to keep every hour for a month and one a day after that, by listing fewer in the index and cleaning up by hand. That is decided in the record of the first hourly layer.
- **Station readings are not a grid.** The SNOTEL sites drawn as points are a small table, not samples over the box. Their file is settled with the layer that draws them ([issue 146](https://github.com/carsonbentley/facet/issues/146), split out of issue 138).
- **Old folders pile up slowly.** A correction or a dead run leaves a few kilobytes behind. If nobody ever cleans up, a correction a week for ten years is 20 MB.
- **The script for cleaning up was built on 2026-12-25** ([issue 144](https://github.com/carsonbentley/facet/issues/144)): [how it is used](../../pipeline/conditions/README.md#cleaning-up). It deletes only when asked, and it is a workflow started by hand, so the rule that no job deletes still holds: no schedule can start it.
- **Reversing it is cheap.** The files are named, versioned and tiny, and every one can be made again from SNODAS's own archive, which goes back to 2003. A finer grid is the same format with more columns, and the page reads the count from the header. Revisit if a source finer than 500 m is taken on, if the ceiling is reached, or if cleaning up by hand turns into a chore.
- **Built on 2026-12-21** ([issue 138](https://github.com/carsonbentley/facet/issues/138)): the layer contract has the grid for the whole box, the snow depth layer reads it, and the slider moves through the index. [How it works](../architecture/renderer/layers.md#a-grid-for-the-whole-box). The page keeps the last eight grids looked at.
