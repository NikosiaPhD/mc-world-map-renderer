# mc-world-map

Read-only tool that scans a Java Edition Minecraft world and renders a flat
top-down map (1 pixel per block) of explored terrain.

## Safety guarantees

- **World files are never modified.** Region (`.mca`) files are opened with
  `"rb"` only. This project never writes into the world folder.
- **Nothing is uploaded.** There is no network usage, telemetry, or remote
  dependency at runtime beyond packages you install locally with `uv`.
- **Output stays separate.** All artefacts go under the `--output` directory.
  The CLI refuses to run if that path sits inside the world folder.

### Minecraft libraries

| Package | Role | Why we trust it |
|---------|------|-----------------|
| [`amulet-nbt`](https://github.com/Amulet-Team/Amulet-NBT) | Parse chunk NBT | Maintained by the Amulet Map Editor team; NBT only (no world writer) |
| `lz4` | Decompress modern region payloads | Widely used, standard codec |

We intentionally **do not** use `amulet-core` or Anvil writer libraries, which
open worlds for read/write and expose `save()` APIs. Region reading is a small
in-repo module that only reads bytes.

## Browser demo

A client-only MVP lives in [`web/`](web/): pick a `region/` folder, render each
`.mca` into a 512×512 PNG tile (sequentially), paint the map progressively, then
export a merged PNG. See [web/README.md](web/README.md).

## Requirements

- Python 3.12+
- [uv](https://docs.astral.sh/uv/)
- A Java Edition world (Anvil format, primarily 1.18+)

## Usage

```bash
uv sync
uv run mc-map render "C:\path\to\your\world" -o ./map-out
```

Optional dimension (default: overworld) and worker count:

```bash
uv run mc-map render "C:\path\to\your\world" -o ./map-out --dimension nether
uv run mc-map render "C:\path\to\your\world" -o ./map-out -j 8
```

Region files are processed in parallel (one worker per `.mca` by default, up to
your CPU count). Surface extraction only decodes the chunk sections touched by
the heightmap, reading a single packed block index per column.
You can also pass a `region/` folder directly instead of the world root.

## Output

```
map-out/
  map.png      # RGB preview; black = unexplored
  map.json     # bounds, palette, coordinate contract for a future UI
  blocks.npz   # uint16 palette indices per pixel (key: "indices")
```

Coordinate mapping (also documented in `map.json`):

- Pixel `(px, pz)` → world block `(origin_x + px, origin_z + pz)`
- World `(wx, wz)` → pixel `(wx - origin_x, wz - origin_z)`

Index `0` in `blocks.npz` means unexplored (RGB black). Other indices map to
entries in `map.json` → `palette`.

## Notes

- Only common surface blocks have hand-tuned colours; unknown / newer blocks
  share one default colour.
- No topography shading, caves, biomes, or lighting — flat surface only.
- Pre-1.18 worlds are best-effort; 1.18+ is the primary target.
