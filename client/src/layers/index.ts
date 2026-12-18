// The layers the page has, in the order they are laid over the ground.
// Adding a layer is adding its module and one line here (ADR 012).

import { aspect } from "./aspect";
import { elevation } from "./elevation";
import type { Layer } from "./layer";
import { runs } from "./runs";
import { slope } from "./slope";

export const LAYERS: readonly Layer[] = [elevation, slope, aspect, runs];
