# ADR 004: Standalone project boundary

- **Status:** Accepted
- **Date:** 2026-12-11
- **Needed by:** M0

## Context

Facet began as the 3D map for a separate fly-fishing conditions project by the same author, covering the same mountains. The two overlap on the surface: both use Wasatch terrain, public weather data and scheduled pipelines.

They differ where it matters. The fishing project is about rivers in summer: stream reaches, flows, water temperature and hatches. Facet is about slopes in winter: aspect, snow, wind and sun. Their core entities (a river reach, a run segment), their seasons and their users are different. A shared map would have had to serve both, and each project's schedule would have depended on the other's.

## Options considered

1. **One product.** A single app with a winter mode and a summer mode. One codebase and one deploy, but one data model stretched over two unrelated domains, and no clear answer to what the product is for.
2. **Two projects with a shared library.** Separate apps that share the terrain renderer or the pipeline code as a package. Avoids duplicate work, but creates a third thing to version and release, and couples both roadmaps to it before either has proved what should be shared.
3. **Two independent projects.** No shared code and no shared data contracts. Some ideas are implemented twice. Each project can be understood, built and changed on its own.

## Decision

Facet is a standalone project. It shares no code, no data contracts and no deployment with the fly-fishing project. Facet owns winter and slopes; the other project owns summer and rivers.

Patterns may be reused as ideas (rules first and learned weights later, scheduled jobs publishing static files), but they are written independently in each repo.

## Consequences

- **Easier:** Facet has one clear purpose and one data model. Its roadmap depends on nothing outside this repo, and a reader can understand the whole system from these docs alone.
- **Harder:** anything both projects need, such as weather ingestion, is built twice. That is accepted, because the shapes differ (gridded snow and wind on slopes here, point flows on river reaches there).
- **No shared identifiers.** Facet does not key anything by river reach ids or any other identifier from the fishing project, and exposes none for it.
- **Revisit if** both projects are running and the same piece of code has clearly been written twice in the same shape. Extraction into a shared package would then be based on two working implementations instead of a guess.
