"""
Extract the top non-air block id for each column in a chunk.

Prefers Heightmaps.WORLD_SURFACE, then looks up the block in section palettes.
Only decodes the sections (and packed indices) actually needed for those Y values.
Falls back to a top-down scan when the heightmap is missing.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

from amulet_nbt import CompoundTag, ListTag, LongArrayTag, NamedTag, StringTag

AIR_IDS = frozenset(
    {
        "minecraft:air",
        "minecraft:cave_air",
        "minecraft:void_air",
        "air",
        "cave_air",
        "void_air",
    }
)


def _as_str(value: Any) -> str:
    if isinstance(value, StringTag):
        return str(value.py_str)
    return str(value)


def _normalize_block_id(name: str) -> str:
    if ":" not in name:
        return f"minecraft:{name}"
    return name


def _root_compound(named: NamedTag) -> CompoundTag:
    root = named.compound
    # Very old worlds nested chunk data under "Level".
    if "sections" not in root and "Level" in root:
        level = root.get("Level")
        if isinstance(level, CompoundTag):
            return level
    return root


def _unpack_packed_indices(
    data: LongArrayTag | None,
    count: int,
    bits: int,
) -> list[int]:
    """
    Unpack Minecraft's post-1.16 packed long arrays.

    Values never span across longs: each long holds floor(64 / bits) entries.
    """
    if data is None or bits <= 0:
        return [0] * count

    values = list(data)
    per_long = 64 // bits
    mask = (1 << bits) - 1
    out: list[int] = []
    for long_val in values:
        unsigned = int(long_val) & ((1 << 64) - 1)
        for i in range(per_long):
            if len(out) >= count:
                break
            out.append((unsigned >> (i * bits)) & mask)
        if len(out) >= count:
            break

    if len(out) < count:
        out.extend([0] * (count - len(out)))
    return out[:count]


def _packed_index_at(data: LongArrayTag, index: int, bits: int) -> int:
    """Read a single packed palette index without unpacking the whole array."""
    per_long = 64 // bits
    long_index = index // per_long
    if long_index < 0 or long_index >= len(data):
        return 0
    offset = index % per_long
    unsigned = int(data[long_index]) & ((1 << 64) - 1)
    mask = (1 << bits) - 1
    return (unsigned >> (offset * bits)) & mask


def _infer_heightmap_bits(num_longs: int, count: int = 256) -> int:
    """
    Infer bits-per-entry from the packed long-array length.

    Vanilla overworld (height 384) uses 9 bits → 37 longs. Inferring from length
    avoids underestimating when empty / light-only sections skew min/max Y.
    """
    for bits in range(1, 32):
        per_long = 64 // bits
        if per_long <= 0:
            continue
        if math.ceil(count / per_long) == num_longs:
            return bits
    # Sensible default for modern overworld / nether / end.
    return 9


def _chunk_y_pos(root: CompoundTag, fallback_section_y: int) -> int:
    """Lowest section Y for heightmap conversion — must be chunk yPos, not min(sections)."""
    y_pos = root.get("yPos")
    if y_pos is not None:
        return int(y_pos)
    return fallback_section_y


def _decode_heightmap(
    heightmaps: CompoundTag,
    y_pos: int,
) -> list[int] | None:
    """
    Return 256 absolute Y coordinates (x + 16*z order), or None if unavailable.

    Absolute Y = (yPos * 16) - 1 + entry (Minecraft Wiki chunk format).
    Do not use min(present sections): chunks often store an extra section below
    yPos for lighting, which would shift every height by -16 and sample stone.
    """
    raw = heightmaps.get("WORLD_SURFACE")
    if not isinstance(raw, LongArrayTag):
        raw = heightmaps.get("WORLD_SURFACE_WG")
    if not isinstance(raw, LongArrayTag):
        return None

    bits = _infer_heightmap_bits(len(raw))
    entries = _unpack_packed_indices(raw, 256, bits)
    min_block_y = y_pos * 16
    return [min_block_y - 1 + entry for entry in entries]


def _section_y(section: CompoundTag) -> int | None:
    y_tag = section.get("Y")
    if y_tag is None:
        return None
    return int(y_tag)


def _read_palette(palette_tag: ListTag) -> list[str]:
    palette: list[str] = []
    for entry in palette_tag:
        if not isinstance(entry, CompoundTag):
            palette.append("minecraft:air")
            continue
        name = entry.get("Name") or entry.get("name")
        if name is None:
            palette.append("minecraft:air")
        else:
            palette.append(_normalize_block_id(_as_str(name)))
    return palette


@dataclass
class _SectionView:
    """Decoded palette + packed block-state data for one 16³ section."""

    palette: list[str]
    data: LongArrayTag | None
    bits: int

    def block_at(self, x: int, y: int, z: int) -> str:
        """x/z local 0..15; y is absolute block Y."""
        local_y = y & 15
        if len(self.palette) == 1 or self.data is None:
            return self.palette[0]
        # Index order is YZX within the 16³ section.
        index = (local_y << 8) | (z << 4) | x
        palette_index = _packed_index_at(self.data, index, self.bits)
        if palette_index < 0 or palette_index >= len(self.palette):
            return "minecraft:air"
        return self.palette[palette_index]


def _parse_section(section: CompoundTag) -> _SectionView | None:
    block_states = section.get("block_states")
    if isinstance(block_states, CompoundTag):
        palette_tag = block_states.get("palette")
        data_tag = block_states.get("data")
    else:
        palette_tag = section.get("Palette") or section.get("palette")
        data_tag = section.get("BlockStates") or section.get("data")

    if not isinstance(palette_tag, ListTag) or len(palette_tag) == 0:
        return None

    palette = _read_palette(palette_tag)
    if len(palette) == 1:
        return _SectionView(palette, None, 0)

    bits = max(4, math.ceil(math.log2(len(palette))))
    if not isinstance(data_tag, LongArrayTag):
        return None
    return _SectionView(palette, data_tag, bits)


class _LazySections:
    """Index sections by Y; decode palette/data only when a section is first used."""

    def __init__(self, root: CompoundTag) -> None:
        self._raw: dict[int, CompoundTag] = {}
        self._decoded: dict[int, _SectionView | None] = {}

        sections_tag = root.get("sections") or root.get("Sections")
        if not isinstance(sections_tag, ListTag):
            return
        for section in sections_tag:
            if not isinstance(section, CompoundTag):
                continue
            sy = _section_y(section)
            if sy is None:
                continue
            self._raw[sy] = section

    def __bool__(self) -> bool:
        return bool(self._raw)

    @property
    def section_ys(self) -> list[int]:
        return list(self._raw.keys())

    def get(self, section_y: int) -> _SectionView | None:
        if section_y in self._decoded:
            return self._decoded[section_y]
        raw = self._raw.get(section_y)
        if raw is None:
            self._decoded[section_y] = None
            return None
        view = _parse_section(raw)
        self._decoded[section_y] = view
        return view

    def block_at(self, x: int, y: int, z: int) -> str:
        view = self.get(y >> 4)
        if view is None:
            return "minecraft:air"
        return view.block_at(x, y, z)

    def scan_column_top(self, x: int, z: int) -> str:
        for sy in sorted(self._raw.keys(), reverse=True):
            view = self.get(sy)
            if view is None:
                continue
            for local_y in range(15, -1, -1):
                y = sy * 16 + local_y
                block = view.block_at(x, y, z)
                if block not in AIR_IDS:
                    return block
        return "minecraft:air"


def surface_blocks(named: NamedTag) -> list[str]:
    """
    Return 256 block ids for the chunk surface, indexed as x + 16*z.

    With a heightmap, only sections that contain surface Y values are decoded,
    and each column reads a single packed palette index (not the full 4096).
    """
    root = _root_compound(named)
    sections = _LazySections(root)
    if not sections:
        return ["minecraft:air"] * 256

    y_pos = _chunk_y_pos(root, min(sections.section_ys))
    min_block_y = y_pos * 16

    heights: list[int] | None = None
    heightmaps = root.get("Heightmaps") or root.get("heightmaps")
    if isinstance(heightmaps, CompoundTag):
        heights = _decode_heightmap(heightmaps, y_pos)

    blocks: list[str] = []

    if heights is not None:
        # Warm only the sections that the heightmap points into.
        needed = {y >> 4 for y in heights if y >= min_block_y}
        for sy in needed:
            sections.get(sy)

        for z in range(16):
            for x in range(16):
                y = heights[x + 16 * z]
                if y < min_block_y:
                    blocks.append("minecraft:air")
                    continue
                block = sections.block_at(x, y, z)
                if block in AIR_IDS:
                    block = sections.scan_column_top(x, z)
                blocks.append(block)
    else:
        for z in range(16):
            for x in range(16):
                blocks.append(sections.scan_column_top(x, z))

    return blocks
