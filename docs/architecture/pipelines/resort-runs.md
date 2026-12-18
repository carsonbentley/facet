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

## Publishing it

The page's runs layer ([layers](../renderer/layers.md)) reads the file from the storage bucket, through the same Worker as the terrain. `.github/workflows/publish-resorts.yml` asks OpenStreetMap, builds the file and uploads it as `resorts/<version>/runs.json`.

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
