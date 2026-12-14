# ADR 019: Station data source

- **Status:** Accepted
- **Date:** 2026-12-14
- **Needed by:** M6

## Context

The conditions pipeline needs measurements from the ground to go with the gridded products (SNODAS, HRRR, the NWS forecast grid): snow depth and snow water at known points, air temperature, and wind where a station has it. Grids say what a model thinks happened over a kilometer or more. Stations say what happened at one spot, and they are what a visitor can check a score against.

Facet is a public site that republishes what it computes (ADR 003). That makes the terms of a data source as important as its coverage: a source that may only be used internally cannot feed a public map.

Three facts, checked on 2026-12-11 and again on 2026-12-14, shape the choice:

- **MesoWest is going away as a source of current data.** The University of Utah's notice says access to current data ends after 2026-12-31 and points users to Synoptic Data. ([notice](https://mesowest.utah.edu/notice.html))
- **Synoptic open access is an application, not a sign-up.** It needs a .edu address and a defined student or faculty research project or non-commercial coursework. Applications are reviewed and approval is not guaranteed. Access lasts one year, is scoped to an approved region and period, and allows one simultaneous API response and one year of history. ([open access](https://synopticdata.com/open-access))
- **Synoptic's terms restrict public display.** Use of its Public Data is "limited to internal purposes unless prior written consent is received". A non-commercial public map is possible, but only with that written consent and with attribution ("Data Aggregated by Synoptic") on the site. ([terms](https://synopticdata.com/tcs))

The first direction for this decision (2026-12-11) was Synoptic through a .edu account. The terms above mean that path needs two approvals from a third party before a single observation can appear on the public site, so the question was reopened.

What the public sources offer:

- **SNOTEL, from the USDA NRCS.** The Air and Water Database REST API serves hourly and daily values with no key or account ([API](https://wcc.sc.egov.usda.gov/awdbRestApi/swagger-ui/index.html)). Seven active SNOTEL sites sit in or beside the central Wasatch: Snowbird (766), Atwater (1308), Brighton (366), Mill-D North (628), Thaynes Canyon (814), Parleys Upper (856) and Mill Creek Canyon (1321), between about 6,960 and 9,260 ft. Hourly values are not quality controlled in real time.
- **National Weather Service API.** `api.weather.gov` serves station observations and the forecast grid as open data, "free to use for any purpose". It needs a User-Agent header and no key. It keeps seven days of observations, and readings can lag by up to 20 minutes. ([documentation](https://www.weather.gov/documentation/services-web-api))

What the public sources lack: SNOTEL sites sit in sheltered clearings at mid elevation, by design. They do not measure ridge-top wind, and none is on a resort's upper mountain. The stations that do that job in the Cottonwoods (resort study plots, UDOT and avalanche-program sites) have been reached through MesoWest. Which of them are also in the NWS API was not checked for this record and is a task for M6.

## Options considered

1. **Public sources as the base, Synoptic optional.** Build the pipeline on SNOTEL and the NWS API. Treat Synoptic as an extra source that is switched on only if the application is approved and written consent for public display is given. Costs a gap in ridge-top and upper-mountain observations until then. Buys a pipeline that no third party can block or switch off.
2. **Synoptic as the required source.** The best station coverage, including the resort and highway networks. M6 cannot ship until both approvals arrive, access must be renewed every year, and the public site depends on consent that can be withdrawn.
3. **Public sources only, never Synoptic.** The simplest terms and nothing to apply for. Gives up the better coverage for good, even if Synoptic would have agreed.

## Decision

Facet's station data comes from public sources: SNOTEL through the NRCS API and observations through the National Weather Service API. Synoptic is an optional adapter, added only after its open-access application is approved and it has given written consent for public display. The product must work, and scores must be computed, without it.

Carson made this choice on 2026-12-14.

## Consequences

- **Easier:** nothing blocks M6. Both base sources need no account, and their data can be republished. A recruiter or user can open the same public API and check a number.
- **Harder:** wind at ridge height comes from the HRRR model rather than from instruments until a station source for it is confirmed. New snow is measured at seven mid-elevation sites and has to be spread over the terrain by the snow model (ADR 006), which makes that model's job larger.
- **Stations are an adapter, like lift status.** Each source is a small module that writes the same station file format. A source that is missing, rate limited or switched off leaves a gap in the file and never fails the pipeline run (the "optional parts fail soft" principle).
- **Every value keeps its source.** Station files record which network each observation came from, so attribution can be shown per source and one source can be removed without touching the others.
- **Provisional data is labeled.** Hourly SNOTEL values are not quality controlled when published. The pipeline applies simple range and spike checks, and the client shows station values as provisional.
- **Good manners with public APIs.** Requests carry a User-Agent that names the project, are made by the scheduled job and never by the browser, and are spaced out. Seven days of NWS history means the job has to run at least that often to keep a record.
- **If Synoptic is added:** its token is stored as a secret of the scheduled job and never reaches the client or the repository. Its attribution line goes on the site as its terms require. The yearly renewal is a calendar task, and the adapter is removed if access or consent ends.
- **Reversal:** moving to option 2 or 3 is a configuration change, because of the adapter boundary. Revisit if the M6 survey shows the public sources miss too much (for example no usable upper-mountain snow or wind observations), if Synoptic approves the application, or if either public API changes its terms.
