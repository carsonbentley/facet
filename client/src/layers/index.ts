// The layers the page has, in the order they are laid over the ground.
// Adding a layer is adding its module and one line here (ADR 012). Snow
// comes before slope, so the slope bands show over it when both are on.

import { aspect } from "./aspect";
import { elevation } from "./elevation";
import type { Layer } from "./layer";
import { runs } from "./runs";
import { slope } from "./slope";
import { snowDepth } from "./snow-depth";

export const LAYERS: readonly Layer[] = [elevation, snowDepth, slope, aspect, runs];
