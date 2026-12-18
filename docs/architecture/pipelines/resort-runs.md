# Resort runs and lifts from OpenStreetMap

The first stage of the resort pipeline: every downhill run and every lift inside the box, on the terrain's grid, each filed under its resort. It is the input for drawing runs on the terrain and for each run's terrain stats, which are the next stages of M5.

- **Code:** [`pipeline/resorts/`](../../../pipeline/resorts/README.md)
- **Decision on licensing:** [ADR 017](../../adr/017-openstreetmap-data-kept-apart.md)
- **Counts:** [`pipeline/resorts/results/runs-report.json`](../../../pipeline/resorts/results/runs-report.json)

## In short

- **One command, one question.** `runs.py` asks a public OpenStreetMap server once for the pistes, lifts and resort outlines in the box and writes one file of about 1 MB.
- **2,064 runs and 179 lifts in 14 places,** read on 2026-12-17. All eleven resorts of the box are there, from Powder Mountain to Sundance.
- **Lines are in the grid's meters** (UTM 12N, [ADR 009](../../adr/009-projection-and-grid.md)), the same numbers the terrain tiles use, so a run can be laid on a tile with no further conversion.
- **The file is OpenStreetMap's data** and says so inside. It is not kept in the repository.

## What is kept

| From OpenStreetMap | Kept as |
| --- | --- |
| A way tagged `piste:type` with `downhill` among its values | A run: its number, name (`piste:name`, or `name`), difficulty and line |
| A closed way of those tagged `area=yes` | A run marked as an area: a bowl or wide slope drawn as its outline |
| A way tagged `aerialway` as a chair lift, gondola, cable car, drag lift or carpet | A lift: its number, name, kind and line |
| A closed way tagged `landuse=winter_sports` with a name | A resort and its outline |

Left out: nordic, hiking, fat-bike, sled and ski-touring trails, lift stations and pylons, and zip lines. Ski-touring routes are backcountry, which is not this pipeline's ground.

## Which resort a run belongs to

- **The resort whose outline holds the run's middle.** The middle is the point half-way along the line.
- **Or the nearest outline within 1.5 km.** Runs that end at a far car park, and lifts from a town, start or end outside the line a mapper drew.
- **Or a resort known by one point.** Nordic Valley has no outline in OpenStreetMap. The box's own list of resorts gives it a point, and it gets what lies within 2.5 km of that point and outside every outline: 42 runs and 6 lifts.
- **Or none.** 15 runs and 4 lifts belong to no resort. They are kept in the file under `outside` and counted.

## What came out

Read from OpenStreetMap on 2026-12-17.

| Place | Runs | Named | Km of runs | Lifts |
| --- | ---: | ---: | ---: | ---: |
| Park City Mountain Resort | 483 | 412 | 261.3 | 42 |
| Deer Valley Resort | 382 | 297 | 190.0 | 34 |
| Powder Mountain Ski Resort | 234 | 224 | 191.3 | 15 |
| Snowbird | 230 | 215 | 101.6 | 14 |
| Snowbasin Resort | 186 | 158 | 95.3 | 13 |
| Alta Ski Area | 140 | 126 | 70.4 | 11 |
| Solitude Mountain Resort | 95 | 95 | 49.6 | 9 |
| Sundance Resort | 95 | 85 | 35.2 | 10 |
| Brighton Resort | 89 | 75 | 44.9 | 8 |
| Wasatch Peaks Ranch | 64 | 61 | 45.1 | 7 |
| Nordic Valley | 42 | 41 | 23.0 | 6 |
| Utah Olympic Park | 15 | 12 | 8.7 | 5 |
| Woodward | 9 | 9 | 3.0 | 4 |
| Soldier Hollow | 0 | 0 | 0.0 | 1 |

A "run" here is one way in OpenStreetMap. A long run is often several ways end to end, so these counts are higher than a resort's own count of its runs. Kilometers leave out runs drawn as areas.

Three places are not public ski resorts in the usual sense: Wasatch Peaks Ranch is private, and Utah Olympic Park and Soldier Hollow are training venues. They are in the file because OpenStreetMap has them, and what the page shows is a later choice.

## What the terrain says about each run

A line from OpenStreetMap has no heights. `stats.py` walks every run and lift over the published terrain and writes what it finds into the same file. The arithmetic is `run_stats.py`, and `terrain.py` reads heights out of the tile pyramid.

| For a run | What it is |
| --- | --- |
| `length`, `top`, `bottom`, `fall` | Meters. Fall is from its top end to its bottom end |
| `pitch` | Degrees. How steeply the line itself goes down: its fall over its length |
| `slope` | Degrees. How steep the ground under it is, whichever way the ground tips: the middle value along the run |
| `steepest` | Degrees. Where the steepest tenth of the run starts |
| `aspect` | The way the ground faces, one of eight, or nothing on ground flatter than 5 degrees |
| `pieces` | The same for each piece of about 100 m, from the top down |

- **Pitch and slope are both kept because they differ.** A cat track across a steep face has a gentle pitch and a steep slope. The return track from Blackjack at Alta drops 173 m in 1.2 km, a pitch of 8 degrees, across ground that is 28 degrees steep. A skier feels the first. The snow lies on the second, and the powder score will read that one.
- **A run is measured from its top**, whichever way it was drawn on the map.
- **A piece has an id that scores can be keyed by:** the run's OpenStreetMap number and the piece's place from the top, such as `10133310/0`. A run is cut into equal pieces of about 100 m. The id holds as long as the map's line does. If a mapper redraws a run, its pieces move with it.
- **It is measured every 10 m on the 4 m level of the pyramid.** That is about a hundred tiles for the whole box, read once each, where the 1 m level would be over a thousand. Every tile read through the Worker counts against its free allowance of requests.
- **A lift** gets its length, the heights of its two ends and its rise.
- **An open slope is not measured.** It is an outline and has no way down. A run with less than four fifths of its length on built ground is not measured either.

**Checked on Alta**, where the test tiles served with the page cover the base area and the lower runs:

- **Heights against a second source.** At both ends of the Transfer Tow and of the Snowpine lift, the tiles and the USGS point elevation service agree to 0.3 m: 2,602.5 m against 2,602.5, 2,635.3 against 2,635.1, 2,621.3 against 2,621.4, 2,645.9 against 2,646.2. The lowest point of any measured run is 2,595 m, and Alta gives its base as 8,530 ft, which is 2,600 m.
- **4 m against 1 m.** The 21 runs on the test tiles were measured again on the 1 m level. Fall differs by a meter at most, slope by under a degree, the steepest tenth by under 2 degrees, and the aspect of none.
- **What it says is what the hill is.** Rustler Four: falls 278 m in 507 m, ground of 36 degrees and 47 at its steepest, facing north-west. Regal Chute: 38 degrees. Corkscrew, a blue: 15 degrees.

The whole box is measured when the file is published, which needs the terrain on the storage host first.

## Publishing it

The page's runs layer ([layers](../renderer/layers.md)) reads the file from the storage bucket, through the same Worker as the terrain. `.github/workflows/publish-resorts.yml` asks OpenStreetMap, builds the file, measures it against a published terrain version and uploads it as `resorts/<version>/runs.json`.

- **Started by hand.** OpenStreetMap's query servers are a shared free service, and runs change a few times a year.
- **A dry run unless told to upload**, like the terrain's workflow.
- **Through `publish.py` and no other way**, so the caps of [the free-tier budget](free-tier-budget.md) are checked first. It is one file of about 1 MB and one write.
- **A version is published once.** The file under `resorts/wasatch-1/` is never changed, so a browser keeps it for a year. Changed lines go out as `wasatch-2`, and `RUNS_URL` in `client/src/main.ts` is pointed at it.

## How it is tested

`pipeline/resorts/test_resort_core.py`, with no network:

- **The grid matches PROJ to the millimeter** at three points across the box. The projection is written out in the code, about twenty lines, so the pipeline needs nothing installed.
- **A run keeps its piste name over the name of the road it follows,** and its line comes out in meters.
- **Only downhill runs and real lifts are kept.**
- **A run goes to the resort its middle is inside,** to a near one when just outside, and to none when far.
- **A resort with no outline is known by its point.**
- **The report holds counts and no lines.**
- **The same answer builds the same file** in whatever order the server sent it.

Seen to fail with the nearness rule switched off and with the piste name ignored.

## What is not done

- **Ways are not joined into whole runs.** The stats stage needs segments anyway. Joining by name for the page is for the stage that draws them.
- **Difficulty is OpenStreetMap's scale,** which is European: easy, intermediate, advanced, expert. Mapping it to green, blue and black is for the page. 114 runs have no rating.
- **Nothing checks the data against a resort's own trail map.** Deer Valley's count includes its 2025 expansion as mapped; nobody has compared.
- **The file has not been published yet.** The workflow below is written and has not been run.
- **No schedule yet.** The overview says weekly. The job comes when something on the page reads the file.
