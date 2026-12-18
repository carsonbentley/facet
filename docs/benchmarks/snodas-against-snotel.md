# SNODAS against the SNOTEL sites, one day

How close the SNODAS grid is to the 23 SNOTEL sites in the box, measured once, for [ADR 006](../adr/006-snow-model.md). It is one evening early in the season, and it is not a test of the grid: SNODAS is corrected with these same sites. It shows the size of the numbers and how the daily check will read.

## What was compared

- **The grid:** `SNODAS_20261218.tar` from the National Snow and Ice Data Center ([G02158](https://nsidc.org/data/g02158/versions/1), the grid cut to the lower 48 states), snow depth and snow water, for 06:00 UTC on 2026-12-18.
- **The sites:** the 23 SNOTEL sites in [`pipeline/weather/stations.json`](../../pipeline/weather/stations.json), hourly snow depth and snow water from the NRCS service at 9 PM Pacific standard time on 2026-12-17, the reading nearest the grid's hour. Inches turned into centimetres and millimetres.
- **How:** each site is compared with the one cell it stands in. Nothing is blended between cells.

## The numbers

| Site | Height, m | Depth at site, cm | Depth in grid, cm | Water at site, mm | Water in grid, mm |
| --- | ---: | ---: | ---: | ---: | ---: |
| Thaynes Canyon | 2,822 | 69 | 61 | 165 | 166 |
| Snowbird | 2,795 | 94 | 74 | 241 | 205 |
| Mill-D North | 2,725 | 48 | 51 | 104 | 120 |
| Brighton | 2,679 | 61 | 63 | 157 | 163 |
| Atwater | 2,667 | 97 | 74 | 236 | 202 |
| Powder Mountain | 2,588 | 76 | 66 | 185 | 182 |
| Parleys Upper | 2,539 | 51 | 44 | 124 | 117 |
| Dry Bread Pond | 2,527 | 48 | 47 | 107 | 107 |
| Horse Ridge | 2,502 | 56 | 42 | 94 | 91 |
| Lightning Ridge | 2,499 | 48 | 42 | 91 | 93 |
| Timpanogos Divide | 2,493 | 56 | 55 | 140 | 156 |
| Lookout Peak | 2,484 | 64 | 57 | 155 | 153 |
| Farmington | 2,414 | 89 | 78 | 224 | 218 |
| Parrish Creek | 2,365 | 79 | 66 | 185 | 176 |
| Ben Lomond Peak | 2,344 | 56 | 59 | 165 | 163 |
| Parleys Summit | 2,313 | 38 | 13 | 79 | 29 |
| Hardscrabble | 2,216 | 38 | 33 | 84 | 79 |
| Kilfoil Creek | 2,204 | 38 | 34 | 76 | 76 |
| Mill Creek Canyon | 2,121 | 41 | 40 | 104 | 93 |
| Farmington Lower | 2,088 | 53 | 59 | 160 | 158 |
| Louis Meadow | 2,054 | 48 | 33 | 76 | 78 |
| Little Bear | 1,993 | 25 | 24 | 56 | 57 |
| Ben Lomond Trail | 1,820 | 36 | 37 | 94 | 92 |

| | Depth | Water |
| --- | ---: | ---: |
| Mean at the sites | 57 cm | 135 mm |
| Mean in the grid | 50 cm | 129 mm |
| Mean difference, either way | 8 cm | 9 mm |
| Grid less site, on average | 7 cm low | 6 mm low |
| Variance explained | 81% | 92% |

## What it says

- **The grid is close at the sites and a little low.** 18 of 23 depths are within 15 cm. The worst is Parleys Summit, 13 cm in the grid against 38 cm on the ground.
- **The two deepest sites are where it is furthest out among the high ones.** Snowbird and Atwater, both in Little Cottonwood, read 94 and 97 cm against 74 in the grid. A cell there takes in a canyon floor and the slopes above it.
- **Water fits better than depth.** Depth also depends on how far the snow has settled, which the model has to work out.
- **None of this covers the upper mountain.** The highest site is at 2,822 m and every one is sheltered. Over the whole box that evening the grid's middle cell held 15 cm, one cell in ten held more than 52 cm, and the deepest held 91 cm.

## The grid over the box

135 rows of 70 cells, 9,450 in all, each 928 m north to south and 704 m east to west. 8,700 held snow. 44 have no value, over Utah Lake and Farmington Bay.
