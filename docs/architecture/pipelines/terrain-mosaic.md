# Terrain mosaic: one grid from many surveys

The first stage of the terrain pipeline ([ADR 005](../../adr/005-terrain-source-and-pipeline.md)). It turns the [source list](terrain-sources.md), fifteen overlapping lidar projects, into one elevation grid for any rectangle of the Wasatch box, and measures what it built.

- **Code:** [`pipeline/mosaic/`](../../../pipeline/mosaic/README.md)
- **Next stage:** [terrain pyramid](terrain-pyramid.md)
- **Test area report:** [`pipeline/mosaic/results/alta-seam.json`](../../../pipeline/mosaic/results/alta-seam.json), measured on 2026-12-16

## What it does

Given a rectangle in UTM meters, `mosaic.py`:

1. **Finds the files.** It looks up which 10 km cells the rectangle touches in `wasatch.json`, and which files cover them, in priority order (newest survey first).
2. **Reads only the rectangle.** The USGS files are cloud-optimized GeoTIFFs, so reading a window fetches the few blocks that hold it. The 4 km test area takes seven seconds, from files that total about 300 MB.
3. **Fills by priority.** Every 1 m sample comes from the first project that has data there. Nothing is blended and nothing is resampled: a sample in the mosaic is a sample a survey measured, at the place it measured it ([ADR 009](../../adr/009-projection-and-grid.md)).
4. **Takes snow-flown ground from an older survey.** The 2020 statewide survey flew about 8 square kilometers over late snow. A [map of that ground](terrain-snow-sources.md) marks the 20 m squares an older survey can replace. On those squares, where the 2020 survey would have supplied the sample, the older survey supplies it. This is the one exception to newest first, and the report lists it as a source of its own, named after its survey with "in place of snow" on the end. One of the older surveys has a height every 2 m. Its ground is filled in to 1 m, which is the one place a sample in the mosaic is not a sample a survey measured ([ADR 005](../../adr/005-terrain-source-and-pipeline.md) says nothing is resampled, and was written before this).
5. **Refuses to guess.** A file that is not in UTM zone 12 north stops the run. A file whose samples are more than a millimeter off the 1 m grid is left out and named in the report. Resampling would be a decision, and this stage does not make it silently. One file in the box is left out this way ([whole-box build](terrain-box.md#one-file-really-is-off-the-grid)).
6. **Writes the mosaic and its provenance.** `heights.tif` holds the heights. `provenance.tif` says which project supplied each sample, so every height can be traced to a survey and a flight window.
7. **Measures the result.** `report.json` says how much each project supplied, how many samples nothing covers, how big the step is at each join, and how the projects disagree wherever two of them overlap.

The arithmetic lives in `core.py`, apart from file reading, and is tested in CI on small made-up grids: priority order, no blending, seams with and without overlap, gaps, an offset that grows with height, and the replacement of marked samples.

## The test area

A square of 4 km at Alta, 443,000 to 447,000 E and 4,493,000 to 4,497,000 N. It was picked because the join between the 2023 Forest Service survey and the 2020 statewide survey runs through it, and a third survey from August 2018 overlaps both.

![The test area as shaded relief, tinted by which survey supplied each sample](alta-seam-mosaic.jpg)

The tan ground is the 2023 survey and the blue ground is the 2020 survey. The join between them crosses ridges and gullies with no visible step.

| Project | Flown | Has data for | Supplies |
| --- | --- | --- | --- |
| NV_USFSR4_D23 | Jul to Sep 2023 | 29.2% | 29.2% |
| UT_StatewideNCentral_2020_A20 | Apr to Aug 2020 | 70.8% | 70.8% |
| UT_Central_QL1_B1_2018 | Aug 2018 | 32.9% | under 0.1% |
| UT_Central_QL1_B1_2018, in place of snow | Aug 2018 | 1,600 samples | 1,600 samples |

All 16 million samples are covered.

As a check on the reading and placing of samples, the stage was also run over the square the M1 tile covers. Its heights matched the M1 tile to 0.5 cm, which was that tile's own rounding step. The M1 tile has since been removed from the repository.

## Seams

A seam is a pair of neighboring samples that came from different projects. The step there is what the height would change by if the other project had supplied the sample, measured at a spot both projects cover.

| Join | Seam samples | Measurable | Median step | 95% within |
| --- | --- | --- | --- | --- |
| 2023 Forest Service and 2020 statewide | 5,932 | 1,605 | +0.13 m | 1.08 m |
| 2023 Forest Service and 2018 | 1,293 | 1,293 | +0.03 m | 0.39 m |
| 2020 statewide and 2018 | 864 | 864 | -0.04 m | 0.24 m |

- **The main join has a median step of 13 cm**, inside the range ADR 005 expected ("a few centimeters to a few decimeters").
- **Most of that join cannot be measured directly.** The 2023 and 2020 surveys were cut to fit each other and overlap by only a sliver, so 73% of the seam has no spot both cover. The 2018 survey gives a second opinion, because it overlaps both: the 2023 survey sits 6 cm below it and the 2020 survey 2 cm above it, which puts the two about 8 cm apart. Both figures say the same thing: a step of about a decimeter.
- **The spread is wide at the very edge.** 5% of the measurable seam samples differ by more than a meter. The samples at the rim of a survey are its worst, and on a 35 degree slope a sideways shift of one meter is 70 cm of height. In shaded relief the join does not show.

## Snow

A flight over snow measures the snow. The source survey raised this for the 2020 statewide project, which began on April 27 and supplies 39% of the box.

In this area the answer is no. The 2020 survey and the August 2018 survey overlap on 598,000 samples, and their median difference is 2 cm, with the 2020 survey the higher of the two. By elevation:

| Elevation | Samples | 2018 minus 2020, median |
| --- | --- | --- |
| 2,750 to 3,000 m | 286,000 | -0.02 m |
| 3,000 to 3,250 m | 301,000 | -0.03 m |
| 3,250 to 3,500 m | 11,000 | 0.00 m |

Snow under the 2020 flight would show as the 2020 survey sitting higher by decimeters or meters, and by more with altitude. It sits 2 to 3 cm higher at every height, which is the size of the offset between any two of these surveys. So at Alta the 2020 survey was flown over bare ground, all but a patch. The [snow map](terrain-snow-sources.md) made later marks 17 squares of 20 m in this area as snow under the flight. Four of them, 1,600 samples, now come from the 2018 survey, which lies 34 cm lower there at the median. This is one overlap in one place. The [whole-box build](terrain-box.md#snow) ran the same comparison for every pair of overlapping projects. It found no snow anywhere the 2020 survey can be tested, and it says how much of that survey cannot be.

## What is not done here

- **The whole box.** This stage builds any rectangle and was run on a few kilometers, as the issue asked. All 5,904 square kilometers are built a cell at a time by the [whole-box build](terrain-box.md), which cuts tiles as it goes so the full mosaic never has to sit in one place. To add up seam and overlap figures from cells measured separately, `core.py` counts differences per centimeter in a tally that can be summed, because a median cannot.
- **Smoothing seams.** ADR 005 says seams are measured first and smoothed only if they show. They are measured. They do not show here.
- **The named gap.** An area that includes it reports uncovered samples. The whole-box build measured it at 0.32 square kilometers ([whole-box build](terrain-box.md#the-gap-is-smaller-than-surveyed-and-is-somewhere-else)). Filling it is a source decision.
- **Vertical datum differences** between projects were not corrected. The overlaps put them at a few centimeters, below the 13 cm seam and at the level of the 2 cm height step of [ADR 010](../../adr/010-tile-addressing-and-encoding.md).
- **Changed ground.** The largest single difference between the 2018 and 2023 surveys in this area is 54 m. That is not noise, and it was not investigated. Cliffs with a small sideways shift, or ground that was moved between the flights, are the likely causes. Newest-first means the mosaic shows the 2023 ground.
