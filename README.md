# mc-world-map

Flat top-down map of a Java Edition Minecraft world (1 pixel per block). World
files stay on your machine — nothing is uploaded.

## Browser (recommended)

Open the hosted app:

**https://nikosiaphd.github.io/mc-world-map-renderer/**

1. Click **Choose region folder**
2. Select the `region` folder inside your world save  
   (e.g. `.minecraft/saves/<World>/region`)
3. Wait for tiles to render, then **Export PNG**

Scroll to zoom, drag to pan. Use Chromium-based browsers for the folder picker;
others fall back to a file chooser.

### Run locally

Serve `src/` over HTTP (opening the HTML file directly will fail — browsers
block ES modules on `file://`):

```bash
python -m http.server 8080 --directory src
```

Then open http://localhost:8080

## Python CLI (high-throughput)

The CLI is optional. Prefer the browser for interactive use. Use Python when
you need parallel region workers, batch jobs, or `map.json` / `blocks.npz`
alongside the PNG.

Requirements: Python 3.12+, [uv](https://docs.astral.sh/uv/)

```bash
uv sync
uv run mc-map render "C:\path\to\your\world" -o ./map-out
```

```bash
uv run mc-map render "C:\path\to\your\world" -o ./map-out --dimension nether
uv run mc-map render "C:\path\to\your\world" -o ./map-out -j 8
```

You can pass a `region/` folder instead of the world root. Output never writes
inside the world folder.

### Output

```
map-out/
  map.png      # RGB preview; black = unexplored
  map.json     # bounds, palette, coordinate contract
  blocks.npz   # uint16 palette indices (key: "indices")
```

- Pixel `(px, pz)` → world `(origin_x + px, origin_z + pz)`
- Index `0` = unexplored

## Notes

- Targets Anvil regions, primarily 1.18+
- Flat surface colors only (no shading, caves, biomes, or lighting)
- Browser export rejects maps with an edge over 16384 px
- License: MIT
