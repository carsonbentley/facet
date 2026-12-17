// The memory budget for loaded terrain tiles: how much the page may hold,
// and how a tile's cost is counted against it.

const MEBIBYTE = 1024 * 1024;

/**
 * The most tile memory a laptop or desktop page holds: 184 tiles of 513
 * samples a side, at 2.77 MB each. The most demanding view measured over
 * the whole range, low along the crest on a 2880 by 1800 screen, uses 176.
 * The rest is ground just left, kept in case the camera turns back.
 */
export const LAPTOP_TILE_BUDGET = 512 * MEBIBYTE;

/**
 * The most a phone page holds: 92 tiles. Mobile browsers close a tab that
 * grows too large, and graphics memory is shared with the rest of the
 * phone. The most demanding view on a 1179 by 2556 screen uses 127, which
 * is more than this. A view's own tiles are kept all the same, so on a
 * phone a low view holds up to 352 MB until heights are kept in 16 bits
 * (issue 81) and the mobile profile draws fewer pixels (issue 74).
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
