# Renderer

How the client turns terrain data into pixels. These pages describe the code as it stands and grow with each milestone.

| Page | What it holds |
| --- | --- |
| [Frame](frame.md) | What happens between page load and one drawn frame: the device, the render pass, the uniforms and the draw call |
| [Coordinates](coordinates.md) | Every coordinate space from the map projection to a pixel, and the conventions for angles and directions |

Pages for level of detail, layers and shadows arrive with the milestones that build them (M3, M4 and M7).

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

What it does not do yet: one tile only, the same detail at every distance, no cast shadows, no layers. Those are M2 to M7 in the [roadmap](../../roadmap.md).
