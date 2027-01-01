# Renderer

How the client turns terrain data into pixels. These pages describe the code as it stands and grow with each milestone.

| Page | What it holds |
| --- | --- |
| [Frame](frame.md) | What happens between page load and one drawn frame: the device, the render pass, the uniforms and the draw call |
| [Coordinates](coordinates.md) | Every coordinate space from the map projection to a pixel, and the conventions for angles and directions |
| [Streaming and level of detail](streaming.md) | How tiles are chosen for a view, fetched, and drawn together without holes or seams |
| [Layers](layers.md) | How a layer plugs into the one terrain shader; the elevation, snow depth, slope, aspect and runs layers, a picture for each tile, a grid for the whole box, the time slider and the switches on the page |
| [The sun](sun.md) | Where the sun stands for a date and a time, the turn from true north onto the grid, how far one sun for the whole box is from the real one, and how it is checked |
| [Cast shadows](shadows.md) | How the page reads the pipeline's horizon files and puts ground in the shade of other ground: when files are fetched, a tile reading part of a coarser map, the lookup in the shader, one sun where the camera looks, and the memory they take |


## Where the renderer is now

The page streams the Alta test area from the tile pyramid: 21 square kilometers, from 1 m lidar, drawn from tiles chosen by how far the camera is. The picture and the method are on the [streaming page](streaming.md).

## Where the renderer is at M1

![Mount Baldy from the north-north-east, lit from the north-west, with contour lines every 50 m](m1-mount-baldy.png)

Mount Baldy and its north face above Alta, from 1 m lidar, seen from the north-north-east. The chutes below the summit and the cat tracks on the lower slopes are real ground, not texture. The picture is a frame from the render test, which draws through the same camera and renderer as the page into an offscreen image of 1280 by 720 pixels. The page adds the caption and the sun sliders.

What M1 draws, in numbers:

| | |
| --- | --- |
| Tile | 1,025 by 1,025 height samples, 1 m apart, about 1 km on a side |
| Download | 1.1 MB of packed heights plus a 1.5 kB manifest |
| Mesh | 2,097,152 triangles, drawn in one call |
| GPU memory | 4.2 MB heightmap texture and a 25.2 MB index buffer |
| Vertex data | None. Each vertex finds its place from its number |

What M1 did not do: more than one tile, less detail with distance, cast shadows, layers. The first two are what [streaming](streaming.md) adds. The M1 tile, its loader and the script that cut it were removed once the page and the tests both read from the pyramid ([issue 62](https://github.com/carsonbentley/facet/issues/62)). They are in the repository's history under `client/public/tiles/m1-baldy/`, `client/src/terrain/tile.ts` and `pipeline/m1-tile/`. Mount Baldy itself comes back when the whole range is built.
