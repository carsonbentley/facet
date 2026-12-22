# Wind snapshot sizes, and the model against the stations

Written by `pipeline/bench/bench_wind.py`. Do not edit by hand. What the numbers mean is in [the benchmark page](../../../docs/benchmarks/wind-source.md).

Days: 2026-12-19, 2026-12-20, 2026-12-21 (UTC), 72 hours of the HRRR analysis. The model's cells are 3 km wide and 656 of them have their centre in the box.

## An hour of wind, in bytes

On the grid of ADR 028, 97 x 247 samples, a stored unit a tenth of a metre a second, the terrain tile's packing and brotli.

| What is written | Least | Mean | Most |
| --- | ---: | ---: | ---: |
| The part of the wind to the east, alone | 4,748 | 5,603 | 6,203 |
| The part to the north, alone | 4,821 | 5,554 | 6,243 |
| Gust, alone | 4,765 | 5,650 | 6,177 |
| East, north and gust in one file | 14,308 | 16,735 | 17,758 |
| Speed, alone | 4,909 | 6,188 | 6,824 |
| Direction in degrees, alone | 5,358 | 8,417 | 11,182 |
| Speed, direction and gust in one file | 15,254 | 20,194 | 23,716 |
| Three grids as plain numbers | 143,754 | 143,754 | 143,754 |
| East, north and gust as three files | 14,383 | 16,807 | 17,835 |

Fetched from NOAA for an hour: 5,669,349 | 5,962,138 | 6,102,872 bytes (least, mean, most) for the 10 m wind and the gust.

A day in one snapshot (the mean wind as two parts, the mean speed and the strongest gust, four grids in one file): 22,847, 22,435, 20,728 bytes for the days above.

The model gives wind along its own grid, whose north is 8.38 degrees from the terrain grid's north in the middle of the box. The script turns it.

Blending compass directions as plain numbers: of 3,425,328 pairs of neighbouring samples, 25,965 lie either side of north, and the worst blend is 180.0 degrees from the true one.

## The model against the stations

100 stations asked, 58 gave wind, 7 of them at or above 3,000 m. Speeds in metres a second. A pair is one station and one hour.

| Stations | Pairs | Station mean | Model 10 m mean | Bias | Mean error | Correlation | Model 80 m mean | Bias | Mean error |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| All | 3,227 | 4.91 | 7.66 | +2.75 | 4.11 | 0.36 | 11.56 | +6.65 | 7.08 |
| At or above 3,000 m | 372 | 8.42 | 8.51 | +0.09 | 2.84 | 0.49 | 12.9 | +4.48 | 5.43 |
| Below 3,000 m | 2,855 | 4.45 | 7.55 | +3.1 | 4.28 | 0.33 | 11.38 | +6.93 | 7.29 |

Gusts, all: 1,525 pairs, station mean 9.6, model mean 12.02, bias +2.42, mean error 4.82.

Direction, all, where the station read 3 m/s or more: 1,979 pairs, mean error 32.2 degrees.

Gusts, at or above 3,000 m: 190 pairs, station mean 15.19, model mean 13.64, bias -1.55, mean error 3.75.

Direction, at or above 3,000 m, where the station read 3 m/s or more: 364 pairs, mean error 19.5 degrees.

### The stations blended, tested on each other

Each station's speed guessed from the other stations that hour, nearer ones counting more. This is what a field blended from the stations would show where there is no station.

| Stations | Pairs | Bias | Mean error | Correlation |
| --- | ---: | ---: | ---: | ---: |
| All | 3,227 | -0.16 | 3.0 | 0.32 |
| At or above 3,000 m | 372 | -3.37 | 3.62 | 0.58 |
| Below 3,000 m | 2,855 | +0.26 | 2.92 | 0.28 |

### Each station

| Station | Elevation, m | Pairs | Station mean | Model 10 m mean | Bias | Mean error | Correlation | Model 80 m mean | Bias | Mean error |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| AMB ALTA - MT BALDY | 3,373 | 49 | 12.71 | 8.31 | -4.4 | 4.67 | 0.01 | 12.33 | -0.38 | 3.34 |
| HDP Hidden Peak | 3,353 | 45 | 12.92 | 9.54 | -3.38 | 4.75 | -0.39 | 13.63 | +0.71 | 4.46 |
| BRW BRIGHTON GREAT WESTERN | 3,220 | 65 | 6.79 | 8.32 | +1.52 | 1.86 | 0.82 | 12.73 | +5.94 | 5.94 |
| ALT ALTA - TOP OF COLLINS | 3,183 | 46 | 7.74 | 8.61 | +0.88 | 2.26 | 0.22 | 12.45 | +4.71 | 4.71 |
| IFF CARDIFF PEAK | 3,066 | 66 | 6.36 | 8.07 | +1.7 | 2.31 | 0.85 | 12.59 | +6.22 | 6.22 |
| PKC PC - Jupiter | 3,053 | 48 | 7.94 | 9.0 | +1.06 | 1.91 | 0.89 | 13.52 | +5.58 | 5.62 |
| PCM04 PC - 9990 | 3,045 | 53 | 6.21 | 8.06 | +1.85 | 2.72 | 0.71 | 13.24 | +7.03 | 7.03 |
| CLN ALTA - COLLINS | 2,945 | 34 | 0.86 | 7.16 | +6.3 | 6.3 | 0.63 | 10.83 | +9.97 | 9.97 |
| OGP SNOWBASIN - MOUNT OGDEN | 2,917 | 53 | 13.17 | 7.31 | -5.86 | 5.94 | 0.51 | 10.17 | -3.0 | 3.66 |
| EMPUT DV - EMPIRE PK | 2,917 | 30 | 10.28 | 12.01 | +1.74 | 2.28 | 0.84 | 16.53 | +6.25 | 6.25 |
| UTPW3 James Peak | 2,873 | 72 | 7.29 | 7.89 | +0.6 | 1.63 | 0.57 | 11.01 | +3.72 | 3.82 |
| REY Reynolds Peak | 2,865 | 64 | 8.09 | 5.69 | -2.4 | 2.82 | 0.74 | 11.14 | +3.05 | 3.35 |
| G8159 GW8159 PARK CITY | 2,853 | 71 | 7.07 | 7.69 | +0.62 | 2.81 | 0.59 | 10.88 | +3.81 | 4.23 |
| MBY DV - MOUNT BALDY | 2,849 | 26 | 10.05 | 8.31 | -1.74 | 2.84 | 0.43 | 11.64 | +1.59 | 2.62 |
| PCM01 PC - Murdock | 2,843 | 46 | 8.92 | 7.68 | -1.24 | 1.84 | 0.67 | 12.02 | +3.1 | 3.53 |
| PCT PC - Summit | 2,835 | 54 | 6.03 | 9.93 | +3.9 | 4.14 | 0.8 | 13.72 | +7.7 | 7.76 |
| PCM06 PC - Daybreak | 2,816 | 55 | 0.86 | 8.57 | +7.71 | 7.71 | 0.75 | 13.55 | +12.69 | 12.69 |
| SB2 SNOWBASIN - STRAW TOP | 2,805 | 68 | 9.01 | 8.2 | -0.81 | 2.34 | 0.61 | 11.44 | +2.43 | 3.57 |
| DVO DV - Ontario | 2,774 | 46 | 1.23 | 10.6 | +9.37 | 9.37 | 0.21 | 15.01 | +13.78 | 13.78 |
| SHPUT Sharp Mountain | 2,769 | 42 | 5.42 | 8.88 | +3.46 | 3.55 | 0.8 | 12.8 | +7.38 | 7.38 |
| PCLML PC - Limelite | 2,755 | 30 | 8.14 | 6.2 | -1.94 | 2.69 | 0.35 | 9.45 | +1.31 | 2.18 |
| PC064 Albion Basin | 2,751 | 72 | 2.03 | 8.87 | +6.84 | 6.84 | 0.86 | 12.87 | +10.85 | 10.85 |
| PCM02 PC - Condor | 2,742 | 50 | 6.08 | 7.92 | +1.84 | 2.07 | 0.89 | 12.13 | +6.05 | 6.05 |
| PCM05 PC - Tombstone | 2,721 | 53 | 4.8 | 9.05 | +4.25 | 4.25 | 0.83 | 13.28 | +8.48 | 8.48 |
| UTPWD Powder Mountain | 2,712 | 37 | 9.85 | 6.37 | -3.48 | 3.83 | 0.13 | 8.55 | -1.3 | 2.39 |
| DVP DV - Park Peak | 2,703 | 48 | 3.68 | 7.91 | +4.23 | 4.23 | 0.75 | 11.85 | +8.17 | 8.17 |
| AGD ALTA - GUARD HOUSE | 2,682 | 67 | 4.39 | 8.03 | +3.65 | 3.79 | 0.5 | 12.26 | +7.87 | 7.87 |
| ATH20 Atwater Study Plot | 2,668 | 52 | 1.6 | 8.05 | +6.44 | 6.44 | 0.38 | 12.37 | +10.76 | 10.76 |
| UTBTN SR-190 at MP 16 Brighton | 2,661 | 70 | 2.99 | 8.37 | +5.38 | 5.38 | 0.81 | 13.28 | +10.29 | 10.29 |
| PC056 Brighton | 2,650 | 72 | 2.73 | 8.03 | +5.3 | 5.31 | 0.8 | 13.2 | +10.47 | 10.47 |
| ATB ALTA - BASE | 2,609 | 47 | 2.75 | 7.86 | +5.11 | 5.11 | 0.23 | 11.96 | +9.21 | 9.21 |
| PC298 The Head | 2,603 | 72 | 8.58 | 5.28 | -3.3 | 3.52 | 0.74 | 8.62 | +0.04 | 2.2 |
| UTALC Alta - Little Cottonwood Canyon | 2,602 | 72 | 3.64 | 7.99 | +4.35 | 4.35 | 0.67 | 12.43 | +8.79 | 8.79 |
| DVB DV - BALD EAGLE | 2,560 | 48 | 3.75 | 9.25 | +5.51 | 5.51 | 0.6 | 13.46 | +9.71 | 9.71 |
| SBT15 SNOWBASIN - STRAWBERRY TOWER 15 | 2,552 | 45 | 4.86 | 9.31 | +4.44 | 4.58 | 0.51 | 12.56 | +7.69 | 7.72 |
| PCM03 PC - Lookout | 2,522 | 56 | 6.12 | 8.9 | +2.78 | 2.83 | 0.87 | 12.64 | +6.52 | 6.52 |
| SND Arrowhead Summit | 2,515 | 56 | 8.34 | 5.89 | -2.46 | 2.84 | 0.44 | 8.91 | +0.56 | 1.95 |
| DVVUL DV - Vulcan | 2,510 | 48 | 3.71 | 7.89 | +4.19 | 4.29 | 0.35 | 11.46 | +7.75 | 7.75 |
| G8160 GW8160 PARK CITY | 2,498 | 71 | 3.75 | 5.75 | +1.99 | 2.36 | 0.72 | 8.11 | +4.35 | 4.44 |
| UTPOW SR-158 at MP 11.5 Powder Mountain | 2,498 | 65 | 4.7 | 7.32 | +2.62 | 2.79 | 0.49 | 10.34 | +5.64 | 5.65 |
| PC018 Park City Mountain Resort | 2,494 | 72 | 3.43 | 9.24 | +5.82 | 5.82 | 0.86 | 12.72 | +9.29 | 9.29 |
| WPKUT West Peak - Utah Olympic Park | 2,467 | 22 | 4.51 | 6.12 | +1.6 | 2.15 | 0.82 | 9.25 | +4.73 | 4.87 |
| TCRUT Canyon Rim - Timpanogos Cave | 2,445 | 53 | 1.12 | 3.84 | +2.72 | 2.81 | 0.41 | 8.26 | +7.14 | 7.14 |
| SBBWK SNOWBASIN - BOARDWALK | 2,436 | 68 | 2.05 | 8.46 | +6.41 | 6.41 | 0.39 | 11.82 | +9.77 | 9.77 |
| G4028 GW4028 COALVILLE | 2,409 | 45 | 0.74 | 6.16 | +5.43 | 5.43 | 0.62 | 9.9 | +9.17 | 9.17 |
| UTONM SR-224 at MP 3 Ontario Mine | 2,354 | 70 | 3.31 | 8.61 | +5.3 | 5.35 | 0.63 | 12.08 | +8.77 | 8.77 |
| SWI SNOWBASIN - WILDCAT | 2,348 | 67 | 5.5 | 9.09 | +3.59 | 3.79 | 0.56 | 12.44 | +6.94 | 6.94 |
| UTWLC White Pine - Little Cottonwood Canyon | 2,341 | 72 | 2.1 | 6.78 | +4.68 | 4.68 | 0.82 | 11.2 | +9.1 | 9.1 |
| ELBUT UDOT LCC Elberts | 2,316 | 67 | 0.35 | 6.31 | +5.96 | 5.96 | 0.77 | 10.58 | +10.23 | 10.23 |
| PC065 Aerie | 2,280 | 63 | 4.13 | 5.32 | +1.19 | 1.98 | 0.88 | 8.24 | +4.11 | 4.49 |
| UTBIG SR-65 at Big Mountain Pass | 2,266 | 46 | 5.31 | 5.69 | +0.38 | 2.58 | 0.27 | 8.36 | +3.05 | 3.69 |
| PC409 MWS UT 5 Big Mountain Pass | 2,265 | 69 | 5.86 | 6.14 | +0.28 | 2.51 | 0.53 | 9.24 | +3.38 | 3.92 |
| SNI SNOWBASIN - MID  BOWL | 2,256 | 71 | 2.29 | 9.17 | +6.89 | 6.89 | 0.18 | 12.58 | +10.3 | 10.3 |
| SPC SPRUCES | 2,256 | 67 | 0.33 | 5.17 | +4.85 | 4.85 | 0.85 | 10.34 | +10.01 | 10.01 |
| DVE DV - BURNS | 2,235 | 48 | 1.55 | 9.27 | +7.73 | 7.73 | 0.08 | 13.6 | +12.05 | 12.05 |
| UTCDF Cardiff - Big Cottonwood Canyon | 2,224 | 72 | 1.61 | 5.64 | +4.02 | 4.08 | 0.45 | 11.22 | +9.61 | 9.61 |
| UUSSD UVU Sundance Study Plot | 2,184 | 45 | 3.98 | 6.17 | +2.19 | 2.92 | 0.48 | 9.31 | +5.34 | 5.37 |
| ABGUT Airbag - Utah Olympic Park | 2,152 | 46 | 2.9 | 5.5 | +2.6 | 2.93 | 0.79 | 8.97 | +6.07 | 6.22 |
