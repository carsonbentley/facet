# ADR 006: The snow on the map is measured data, not a simulation

- **Status:** Accepted
- **Date:** 2026-12-18
- **Needed by:** M6

## Context

M6 puts snow on the terrain: how deep it is, how much water it holds and how much is new ([roadmap](../roadmap.md)). The powder score of M8 is built on those numbers. Facet has to get them for every point of a box 48 km wide and 123 km tall, every day, with no server and no budget ([ADR 003](003-static-hosting-scheduled-jobs.md)).

The forces:

- **Snow is measured at very few points.** 23 SNOTEL sites stand in the box, between 1,820 and 2,822 m, each in a sheltered clearing by design ([ADR 019](019-station-data-source.md)). The terrain goes on to over 3,500 m, and most of what is skied is above the highest site.
- **Somebody already fills the gaps, every day.** The National Weather Service's snow office, NOHRSC, runs SNODAS: a snow model for the whole country that is corrected each day with station, aircraft and satellite measurements, SNOTEL's among them. The National Snow and Ice Data Center keeps every day since 30 September 2003 as [data set G02158](https://nsidc.org/data/g02158/versions/1).
- **A snow model of Facet's own is a project in itself.** Working out a snowpack from weather needs a season of hourly inputs, radiation that no station here measures, and a comparison with snow pits before anyone should believe it. The roadmap has that as M11, optional, with a model that already exists.
- **The terrain is a thousand times finer than any snow product.** Tiles go down to 1 m. A map that draws 1 km numbers on 1 m ground can look as if it knows every gully, and it does not.

What SNODAS is, checked on 2026-12-18 with that day's file:

- One file a day for the lower 48 states, 17.7 MB. It is for 06:00 UTC, which is 11 PM mountain standard time the evening before. It was at the data center at 14:00 UTC, 7 AM in the mountains, on both days looked at.
- Eight grids: snow depth, snow water, the day's snowfall and rain as water, melt, the snowpack's temperature and two kinds of sublimation. Whole numbers, depth and water in millimetres.
- Cells of 30 seconds of arc. Over the box that is 928 m north to south and 704 m east to west: 135 rows of 70, 9,450 cells. 44 of them have no value, over Utah Lake and Farmington Bay.
- The data center asks that the data set be cited, says it is "not recommended for use for quantitative water budget analysis", and has put it on its "Basic" level of service for lack of funding.

How well it fits the mountains is known in outline. In the Colorado Rockies it explained 72% of the variance of snow depth measured in forest and 16% above treeline, where wind moves the snow about ([Clow and others, 2012](https://pubs.usgs.gov/publication/70009700)). On 2026-12-18 it was [within 8 cm of the 23 SNOTEL sites in the box on average](../benchmarks/snodas-against-snotel.md), and 7 cm low. That agreement flatters it, since those sites are among its inputs.

## Options considered

1. **SNODAS for the grid, SNOTEL for the points.** Take the daily grid as the snow everywhere and show the stations beside it. Costs one 18 MB download a day and almost no code. The snow changes on the map once a day, and a cell is most of a square kilometre.
2. **Simulate the snowpack in Facet's pipeline.** The finest result in principle, on the terrain's own grid, hour by hour. Weeks of work, inputs the archive does not have yet, and numbers nobody has checked. It would hold up M6 and everything after it.
3. **Spread the SNOTEL readings over the terrain by elevation.** Fit depth against height each hour and apply it to every tile. Hourly and simple. With 23 sheltered sites that all stand below 2,822 m it guesses the whole upper mountain from a line drawn through the lower one, and takes no account of which side of the range a storm favoured.
4. **The HRRR weather model's snow depth.** Hourly, and already needed for wind. Its cells are 3 km, nine times the area of a SNODAS cell, and its snow is not corrected with the stations' snow measurements the way SNODAS is.

## Decision

The snow on the map is the SNODAS daily grid, the stations are SNOTEL's own readings shown as points, and Facet's pipeline simulates nothing.

**Depth and water come from SNODAS.** The conditions job fetches the day's file from the data center, cuts out the box and puts it on the terrain's grid ([ADR 009](009-projection-and-grid.md)). It is one snapshot a day, named for 06:00 UTC ([ADR 014](014-time-model.md)).

**New snow is the grid's own snowfall.** SNODAS gives the day's snowfall as water. That is used for "new in the last day", and not the difference between two days' depths, because snow settles and a difference would call a settling day a loss.

**A cell is drawn as a cell's worth of knowledge.** Values are blended smoothly from one cell's centre to the next, so the map shows no squares that mean nothing. Nothing is added by height, by the way a slope faces or by wind. The legend says the snow is known to about a kilometre.

**SNOTEL is shown, and is the check.** Each site is a point with its own hourly readings, labelled provisional. The grid is for the evening before, so a site's change in depth since then is how the page shows snow that fell overnight. Each day the job writes down the difference between the grid and every site, and the page can say how far apart they are that day. The grid is not bent to fit the sites: SNODAS has already taken them in.

**The page credits both.** SNODAS is cited as the data center asks, and SNOTEL as the Natural Resources Conservation Service's.

Carson set the direction, data and not simulation, when the project was planned on 2026-12-11. The four points of detail above were filled in when this record was written.

## Consequences

- **M6 can be built now.** One download, one cut, one change of grid. A day of the whole box is 9,450 numbers a layer.
- **The snow layer moves once a day.** The slider shows a new depth at about 7 AM, for 11 PM the night before. Wind and temperature will move hourly beside it. Overnight snow is seen at the stations first, and on the grid a day later.
- **The map knows nothing finer than a kilometre.** It cannot tell a loaded gully from the scoured ridge beside it. Where the snow has been moved by wind or kept by shade is the job of the wind and sun layers (M9), which are drawn as layers of their own and never folded into the depth.
- **It is least sure exactly where the skiing is.** Above treeline the grid's fit is poor, by the Colorado study, and the box has no station there to check it. The page says so in the legend, and the score's panel shows depth as one factor among several ([ADR 016](README.md), still to be written).
- **Facet depends on one free product.** If a day's file is late or missing, that day has no snapshot and the slider shows the gap. If SNODAS stopped, option 4 is the fallback and is poorer; the weather archive ([ADR 024](024-weather-archive.md)) and the stations would be untouched.
- **Nothing here says whether a slope is safe.** Depth and new snow are facts about a square kilometre. The page links the Utah Avalanche Center's forecast and makes no statement of its own.
- **The modelled snowpack stays separate.** M11 runs SNOWPACK on the archive and shows layers at a point, labelled as modelled. It does not replace this grid.
- **Reversing it is a change to one job.** The page reads snapshots and does not know where they came from. Revisit if the daily check against SNOTEL drifts past about 20 cm on average, if a finer product that may be republished appears for the Wasatch, or if once-a-day depth proves too slow for the score after a real storm.
