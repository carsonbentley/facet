// The memory budget for loaded terrain tiles: how much the page may hold,
// and how a tile's cost is counted against it.

const MEBIBYTE = 1024 * 1024;

/**
 * The most tile memory a laptop or desktop page holds: 289 tiles of 513
 * samples a side with their textures, at 1.77 MB each. The most demanding
 * view measured over the whole range, skimming the ground on a 2880 by
 * 1800 screen, needs 235 MB: it uses 176 tiles and draws 116, and a tile
 * that is not drawn needs only its heights, 0.5 MB. The rest is ground
 * just left, kept in case the camera turns back.
 */
export const LAPTOP_TILE_BUDGET = 512 * MEBIBYTE;

/**
 * The most a phone page holds: 144 tiles with their textures. Mobile
 * browsers close a tab that grows too large, and graphics memory is shared
 * with the rest of the phone. The most demanding view on a 1179 by 2556
 * screen needs 165 MB, which leaves room for 51 more tiles. The mobile
 * profile will draw fewer pixels and so need fewer tiles (issue 74).
 */
export const PHONE_TILE_BUDGET = 256 * MEBIBYTE;

/** What the page can tell about the device it is on. */
export interface DeviceHints {
  /** `navigator.deviceMemory`: the device's memory in gigabytes, rounded down to a power of two. Chrome only. */
  deviceMemory?: number;
  /** Whether the main pointer is a finger: `matchMedia("(pointer: coarse)")`. */
  coarsePointer: boolean;
}

/**
 * The tile budget for a device, in bytes. A browser does not say how much
 * memory a page may use, so the device is sorted into one of two classes:
 * a phone if it reports 4 GB or less, or reports nothing and is driven by
 * touch. A tablet with a keyboard is treated as a phone, which only costs
 * it some reloading.
 */
export function tileBudgetFor({ deviceMemory, coarsePointer }: DeviceHints): number {
  const small = deviceMemory === undefined ? coarsePointer : deviceMemory <= 4;
  return small ? PHONE_TILE_BUDGET : LAPTOP_TILE_BUDGET;
}

/** "86 MB", in the mebibytes the budget is written in. */
export function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / MEBIBYTE)} MB`;
}
