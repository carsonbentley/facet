// The conditions index of ADR 014: the one file that says which snapshots
// there are. The page reads it once, and then only the grids the slider
// stops on. Files and addresses are in UTC. What a reader sees is
// mountain time, whatever their own zone.

/**
 * Where conditions are read from: the storage bucket through the tile
 * Worker (ADR 027). Nothing is ever added to an address under it.
 */
export const CONDITIONS_URL = "https://facet-tiles.carsonbentley7.workers.dev/conditions/";

const FORMAT = "facet-conditions-index/1";

/** One layer at one moment, as the index lists it. Times are UTC, as 2026-12-18T06:00:00Z. */
export interface Snapshot {
  /** The moment the snapshot shows. */
  for: string;
  /** When the pipeline made it. */
  made: string;
  /** The time of the latest reading that went into it. */
  newestInput: string;
  /** Its folder, counted from the index's own. */
  folder: string;
}

export interface ConditionsIndex {
  format: string;
  made: string;
  layers: Record<string, { unit: string; snapshots: Snapshot[] }>;
}

/** Fetches and checks the index under `base`, which ends in a slash. */
export async function loadIndex(base: string): Promise<ConditionsIndex> {
  const url = `${base}index.json`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const index = (await response.json()) as ConditionsIndex;
  if (index.format !== FORMAT) {
    throw new Error(`${url} is "${index.format}", and this page reads "${FORMAT}"`);
  }
  return index;
}

/** A layer's snapshots, oldest first. None if the index does not have the layer. */
export function snapshotsOf(index: ConditionsIndex, layer: string): Snapshot[] {
  const listed = index.layers[layer]?.snapshots ?? [];
  return [...listed].sort((a, b) => Date.parse(a.for) - Date.parse(b.for));
}

/** The address of a snapshot's grid. */
export function gridUrl(base: string, snapshot: Snapshot): string {
  return `${base}${snapshot.folder}/grid.bin`;
}

const MOUNTAIN = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Denver",
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  timeZoneName: "short",
});

/**
 * A UTC time as a reader sees it: "Sat, Dec 19, 11 PM MST". Always
 * mountain time, with its zone, so the hour that happens twice in
 * November reads as two different hours (ADR 014).
 */
export function mountainTime(utc: string): string {
  return MOUNTAIN.format(new Date(utc));
}

const HOUR_MS = 60 * 60 * 1000;

/** How far apart a layer's snapshots are when none is missing, and what the page calls that. */
export interface Step {
  ms: number;
  one: string;
  many: string;
}
/** Snow: a snapshot a day (ADR 006). */
export const DAILY: Step = { ms: 24 * HOUR_MS, one: "day", many: "days" };
/** Wind: a snapshot an hour (ADR 029). */
export const HOURLY: Step = { ms: HOUR_MS, one: "hour", many: "hours" };

/**
 * How many whole steps of a layer are missing between a snapshot and the
 * one before it: 0 when they are one step apart, and for the first. A gap
 * is shown as a gap and never filled in (ADR 014).
 */
export function missingBefore(snapshots: readonly Snapshot[], at: number, step: Step): number {
  const here = snapshots[at];
  const before = snapshots[at - 1];
  if (!here || !before) return 0;
  return Math.max(0, Math.round((Date.parse(here.for) - Date.parse(before.for)) / step.ms) - 1);
}

/** The whole days of a daily layer missing before a snapshot. */
export function daysMissingBefore(snapshots: readonly Snapshot[], at: number): number {
  return missingBefore(snapshots, at, DAILY);
}
