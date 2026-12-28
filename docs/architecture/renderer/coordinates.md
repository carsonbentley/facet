# Coordinates

Every coordinate space a height sample passes through on its way to a pixel, in order. Most rendering bugs are a mix-up between two of these, so each has one definition and one place in the code that converts into it.

| Space | Axes and units | Where it lives |
| --- | --- | --- |
| Map | Easting and northing in meters, UTM zone 12 north (EPSG:26912); heights in meters above NAVD88 | Source lidar and tile manifests |
| Heightmap grid | Column and row, counted from the north-west sample | A decoded tile, the heightmap texture |
| World | X east, Y north, Z up, in meters from a local origin | Everything on the CPU and in shaders |
| Clip | X right, Y up, depth 1 at the near plane falling toward 0 | Output of the vertex shader |
| Pixels | Column and row from the top-left corner | The canvas and the test's images |

## Map

Source data is in UTM zone 12 north. A northing in the Wasatch is about 4,490,000 m. This is the project's one grid for all published data ([ADR 009](../../adr/009-projection-and-grid.md)).

## Heightmap grid

Row 0 is the north edge and column 0 is the west edge, the same layout as the source rasters, so the pipeline never flips an image. A sample is the height at a point (the center of the source pixel), not the average over a square. Sample `(column, row)` is stored at index `row × size + column`.

## World

X is east, Y is north, Z is up, and the unit is the meter. This matches the map, so terrain needs no axis swap, and slope, aspect and sun math read the same in the client as in the pipeline.

The world is measured from a local origin, not from the map's zero. A 32-bit float, which is what the GPU works in, holds 4,490,000 only to the nearest half meter. Terrain sent in raw map coordinates would snap to a half-meter grid and shimmer as the camera moves. The loader (`terrain/pyramid.ts`) subtracts an origin near the terrain, the middle of the built area rounded to whole meters, and keeps it in 64-bit numbers:

```
world x = easting  − origin easting
world y = northing − origin northing
world z = height in meters, unchanged
```

For the Alta test area the origin is easting 444,881, northing 4,495,072, and the built ground spans about −2,305 m to +2,305 m on both axes. `west` and `north` are a tile's north-west sample in world meters, worked out from its address. A grid sample lands in the world at:

```
x = west  + column × spacing
y = north − row    × spacing
```

Y falls as the row number grows, because rows run north to south.

## Directions and angles

All compass bearings are measured clockwise from north, as on a map, and all code works in radians.

| Thing | Definition |
| --- | --- |
| Camera azimuth | Bearing from the target to the camera. At 0 the camera is north of the target, looking south |
| Camera elevation | Angle of the camera above the horizon as seen from the target, kept between 2° and 89° |
| Sun azimuth | Bearing of the sun from the grid's north (world +Y), which is 0.45° west of true north at the middle of the box. At 90° the light comes from the east. [The sun](sun.md) has the turn between the two norths |
| Sun elevation | Angle of the sun above the horizon |
| Gradient | Rise toward the east and rise toward the north, in meters per meter. A slope that climbs to the east has a positive first value |

A bearing and an elevation become a unit vector the same way for the camera and the sun:

```
x = cos(elevation) × sin(azimuth)
y = cos(elevation) × cos(azimuth)
z = sin(elevation)
```

## Clip space and depth

The camera (`camera/orbit.ts`) builds one matrix, view-projection, that takes world space to WebGPU clip space: X to the right, Y up, both from −1 to 1 across the frame.

Depth is reversed and has no far plane. A point at distance `d` in front of the camera gets depth `near / d`: 1 at the near plane, falling toward 0 far away, never reaching it. The depth buffer is 32-bit float, cleared to 0, and a fragment is kept when its depth is greater. Floats are most precise near 0 and perspective crowds depth values near the camera, and the two effects cancel. Precision stays even from a few meters out to the far side of the range. The usual setup, depth from 0 to 1 with a far plane, would make distant ridges flicker against each other.

The near plane is 1% of the camera's distance to its target, so zooming in does not clip the ground and zooming out does not waste precision.

## Pixels

Column and row count from the top-left corner, so clip Y is flipped: `pixel y = (0.5 − clip y / 2) × height`. The render test uses this, with the inverse of the view-projection matrix, to turn a pixel back into a ray and check what the GPU drew there.
