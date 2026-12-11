# Roadmap

Eleven milestones take Facet from an empty repo to a two-mode terrain explorer, in about 7 to 9 months of part-time work. Each milestone ends with something visible and has a written "done when", so progress is never a matter of opinion.

Efforts are rough part-time estimates. Exit criteria are tightened when a milestone starts.

## Phases

| Phase | Milestones | What exists at the end |
| --- | --- | --- |
| Foundation | M0, M1 | A deployed WebGPU page drawing one real Wasatch tile |
| Terrain | M2 to M4 | The whole range, streamed at any zoom, with slope, aspect and elevation layers |
| Resort and conditions | M5 to M8 | Runs and lifts on the terrain, snow and wind over time, and the powder score |
| Backcountry and polish | M9, M10 | Backcountry mode, status adapters, atmosphere and a mobile profile |

M8 is the first point where the app answers "where should I ski today?". M3 is the deepest engineering.

## Milestones

### Foundation

| # | Milestone | Done when | Effort |
| --- | --- | --- | --- |
| M0 | Repo, docs skeleton, ADR template, CI, WebGPU hello-triangle | CI is green, the triangle renders on a deployed URL, ADRs 001 to 004 are merged | 1 week |
| M1 | One Little Cottonwood tile with lighting and an orbit camera | A real 1 m tile renders lit and can be orbited; screenshot in the docs | 1 to 2 weeks |

### Terrain

| # | Milestone | Done when | Effort |
| --- | --- | --- | --- |
| M2 | Terrain pipeline for the whole Wasatch box, on a CDN | One command rebuilds the pyramid; manifest and tiles load from the CDN | 2 to 3 weeks |
| M3 | Quadtree level-of-detail streaming | Fly across the whole range with no cracks or visible popping, inside a written frame-time and memory budget | 4 to 6 weeks |
| M4 | Slope, aspect and elevation layers, plus the layer interface | Three layers toggle independently through the plug-in contract; slope bands at 30 to 35, 35 to 45 and 45+ degrees | 1 to 2 weeks |
