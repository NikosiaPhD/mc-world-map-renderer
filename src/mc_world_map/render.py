"""Assemble explored chunks into PNG + metadata artefacts."""

from __future__ import annotations

import json
import logging
import os
from concurrent.futures import ProcessPoolExecutor, as_completed
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image

from mc_world_map.chunk_surface import AIR_IDS, surface_blocks
from mc_world_map.colors import (
    DEFAULT_RGB,
    UNEXPLORED_ID,
    UNEXPLORED_RGB,
    color_for,
)
from mc_world_map.region_reader import (
    RegionFile,
    chunk_world_origin,
    iter_region_files,
)

log = logging.getLogger(__name__)


@dataclass
class ChunkSurface:
    origin_x: int
    origin_z: int
    # 16x16 block ids, row-major x then z within the chunk (x + 16*z).
    blocks: list[str]


@dataclass
class MapData:
    origin_x: int
    origin_z: int
    width: int
    height: int
    # shape (height, width) — row = z, col = x
    block_ids: np.ndarray
    palette: list[str] = field(default_factory=list)
    index_grid: np.ndarray | None = None


def _process_region_file(path_str: str) -> tuple[str, list[tuple[int, int, list[str]]]]:
    """
    Worker: read one .mca and return (filename, [(origin_x, origin_z, blocks), ...]).

    Top-level so Windows process pools can pickle it.
    """
    path = Path(path_str)
    region = RegionFile(path)
    assert region.coord is not None
    results: list[tuple[int, int, list[str]]] = []
    for local_cx, local_cz, named in region.iter_chunk_nbt():
        ox, oz = chunk_world_origin(region.coord, local_cx, local_cz)
        results.append((ox, oz, surface_blocks(named)))
    return path.name, results


def collect_surfaces(region_dir: Path, *, workers: int | None = None) -> list[ChunkSurface]:
    files = list(iter_region_files(region_dir))
    if not files:
        raise FileNotFoundError(f"No .mca region files found in {region_dir}")

    paths = [str(path) for path, _ in files]
    total = len(paths)
    if workers is None:
        # Cap so we don't spawn dozens of processes for a huge world listing.
        workers = min(total, max(1, os.cpu_count() or 1))

    log.info("Reading %d region file(s) with %d worker(s)", total, workers)

    surfaces: list[ChunkSurface] = []
    done = 0

    if workers == 1 or total == 1:
        for path_str in paths:
            name, chunks = _process_region_file(path_str)
            done += 1
            surfaces.extend(ChunkSurface(ox, oz, blocks) for ox, oz, blocks in chunks)
            log.info("Finished %s (%d/%d) — %d chunks", name, done, total, len(chunks))
    else:
        with ProcessPoolExecutor(max_workers=workers) as pool:
            futures = {pool.submit(_process_region_file, p): p for p in paths}
            for future in as_completed(futures):
                name, chunks = future.result()
                done += 1
                surfaces.extend(
                    ChunkSurface(ox, oz, blocks) for ox, oz, blocks in chunks
                )
                log.info(
                    "Finished %s (%d/%d) — %d chunks",
                    name,
                    done,
                    total,
                    len(chunks),
                )

    if not surfaces:
        raise RuntimeError(f"No readable chunks found under {region_dir}")
    return surfaces


def assemble(surfaces: list[ChunkSurface]) -> MapData:
    min_x = min(s.origin_x for s in surfaces)
    min_z = min(s.origin_z for s in surfaces)
    max_x = max(s.origin_x + 15 for s in surfaces)
    max_z = max(s.origin_z + 15 for s in surfaces)

    width = max_x - min_x + 1
    height = max_z - min_z + 1
    # Object array of block id strings; empty string = unexplored.
    grid = np.empty((height, width), dtype=object)
    grid.fill("")

    for surface in surfaces:
        for z in range(16):
            for x in range(16):
                block = surface.blocks[x + 16 * z]
                px = surface.origin_x + x - min_x
                pz = surface.origin_z + z - min_z
                # Skip painting pure air so "empty" columns inside a chunk
                # still count as explored terrain of air — actually for maps
                # air on surface is rare; keep it as a real sample.
                grid[pz, px] = block

    return MapData(
        origin_x=min_x,
        origin_z=min_z,
        width=width,
        height=height,
        block_ids=grid,
    )


def _build_palette_and_indices(map_data: MapData) -> None:
    # Index 0 = unexplored.
    palette: list[str] = [UNEXPLORED_ID]
    index_of: dict[str, int] = {UNEXPLORED_ID: 0}

    flat = map_data.block_ids.ravel()
    indices = np.zeros(flat.shape[0], dtype=np.uint16)

    for i, block in enumerate(flat):
        if block == "" or block is None:
            continue
        idx = index_of.get(block)
        if idx is None:
            if len(palette) >= 65535:
                block = "__overflow__"
                idx = index_of.get(block)
                if idx is None:
                    idx = len(palette)
                    index_of[block] = idx
                    palette.append(block)
            else:
                idx = len(palette)
                index_of[block] = idx
                palette.append(block)
        indices[i] = idx

    map_data.palette = palette
    map_data.index_grid = indices.reshape(map_data.height, map_data.width)


def render_rgb(map_data: MapData) -> np.ndarray:
    """Return HxWx3 uint8 image; unexplored stays black."""
    rgb = np.zeros((map_data.height, map_data.width, 3), dtype=np.uint8)
    flat_blocks = map_data.block_ids.ravel()
    flat_rgb = rgb.reshape(-1, 3)

    # Cache colours so each unique block id is looked up once.
    cache: dict[str, tuple[int, int, int]] = {
        "": UNEXPLORED_RGB,
    }
    for air in AIR_IDS:
        # Explored air column: dark gray, not pure black.
        cache[air] = (20, 20, 20)

    for i, block in enumerate(flat_blocks):
        key = "" if block is None else str(block)
        colour = cache.get(key)
        if colour is None:
            colour = color_for(key)
            cache[key] = colour
        flat_rgb[i] = colour

    _draw_origin_axes(rgb, map_data.origin_x, map_data.origin_z)
    return rgb


def _draw_origin_axes(rgb: np.ndarray, origin_x: int, origin_z: int) -> None:
    """Paint 1px black lines where world X=0 and world Z=0 cross the map."""
    height, width, _ = rgb.shape
    # World X=0 → vertical line (constant image column).
    px = -origin_x
    if 0 <= px < width:
        rgb[:, px] = (0, 0, 0)
    # World Z=0 → horizontal line (constant image row).
    pz = -origin_z
    if 0 <= pz < height:
        rgb[pz, :] = (0, 0, 0)


def write_outputs(
    map_data: MapData,
    output_dir: Path,
    *,
    dimension: str,
    world_path: Path,
) -> None:
    _build_palette_and_indices(map_data)
    assert map_data.index_grid is not None

    rgb = render_rgb(map_data)
    image = Image.fromarray(rgb, mode="RGB")
    png_path = output_dir / "map.png"
    image.save(png_path)
    log.info("Wrote %s (%dx%d)", png_path, map_data.width, map_data.height)

    npz_path = output_dir / "blocks.npz"
    np.savez_compressed(npz_path, indices=map_data.index_grid)
    log.info("Wrote %s", npz_path)

    palette_entries = []
    for block_id in map_data.palette:
        if block_id == UNEXPLORED_ID:
            rgb_tuple = UNEXPLORED_RGB
        elif block_id == "__overflow__":
            rgb_tuple = DEFAULT_RGB
        elif block_id in AIR_IDS:
            rgb_tuple = (20, 20, 20)
        else:
            rgb_tuple = color_for(block_id)
        palette_entries.append({"id": block_id, "rgb": list(rgb_tuple)})

    meta = {
        "format_version": 1,
        "dimension": dimension,
        "world_path": str(world_path),
        "origin_x": map_data.origin_x,
        "origin_z": map_data.origin_z,
        "width": map_data.width,
        "height": map_data.height,
        "pixels_per_block": 1,
        "unexplored_index": 0,
        "coordinate_system": {
            "pixel_to_world": "world_x = origin_x + px; world_z = origin_z + pz",
            "world_to_pixel": "px = world_x - origin_x; pz = world_z - origin_z",
            "axis_notes": "Image row 0 is north (min z); column 0 is west (min x).",
        },
        "files": {
            "map_png": "map.png",
            "blocks_npz": "blocks.npz",
            "blocks_npz_key": "indices",
        },
        "palette": palette_entries,
    }

    json_path = output_dir / "map.json"
    json_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    log.info("Wrote %s", json_path)


def render_world(
    region_dir: Path,
    output_dir: Path,
    *,
    dimension: str,
    world_path: Path,
    workers: int | None = None,
) -> MapData:
    surfaces = collect_surfaces(region_dir, workers=workers)
    map_data = assemble(surfaces)
    write_outputs(map_data, output_dir, dimension=dimension, world_path=world_path)
    return map_data
