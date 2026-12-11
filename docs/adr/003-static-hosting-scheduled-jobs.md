# ADR 003: Static hosting with scheduled jobs

- **Status:** Accepted
- **Date:** 2026-12-11
- **Needed by:** M0

## Context

Facet shows data that changes on a known rhythm. Terrain changes almost never. Runs and lifts change a few times a season. Snow and weather change hourly at most, and the sources themselves publish on a schedule (SNODAS daily, HRRR hourly). Nothing in the product depends on who the visitor is: there are no accounts, no saved state and no writes from the browser.

The project is run by one person with a budget close to zero, and it should keep working during a storm, which is exactly when the most people look at it.
