// The layers the page has, in the order they are laid over the ground.
// Adding a layer is adding its module and one line here (ADR 012). Snow
// and wind come before slope, so the slope bands show over them when both
// are on. Wind comes after snow and covers most of it.

import { aspect } from "./aspect";
import { elevation } from "./elevation";
import type { Layer } from "./layer";
import { runs } from "./runs";
import { slope } from "./slope";
import { snowDepth } from "./snow-depth";
import { wind } from "./wind";

export const LAYERS: readonly Layer[] = [elevation, snowDepth, wind, slope, aspect, runs];
