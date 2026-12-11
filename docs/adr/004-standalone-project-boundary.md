# ADR 004: Standalone project boundary

- **Status:** Accepted
- **Date:** 2026-12-11
- **Needed by:** M0

## Context

Facet began as the 3D map for a separate fly-fishing conditions project by the same author, covering the same mountains. The two overlap on the surface: both use Wasatch terrain, public weather data and scheduled pipelines.

They differ where it matters. The fishing project is about rivers in summer: stream reaches, flows, water temperature and hatches. Facet is about slopes in winter: aspect, snow, wind and sun. Their core entities (a river reach, a run segment), their seasons and their users are different. A shared map would have had to serve both, and each project's schedule would have depended on the other's.
