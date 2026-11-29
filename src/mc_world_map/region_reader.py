"""
Read-only Anvil (.mca) region file access.

Opens every file with mode \"rb\". Never writes. Never seeks for write.
Chunk NBT is parsed with amulet-nbt after local decompression.
"""

from __future__ import annotations

import re
import struct
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator

import lz4.block
from amulet_nbt import NamedTag, load as load_nbt

# Region file layout: 1024 location entries + 1024 timestamps = 8 KiB header.
_SECTOR_BYTES = 4096
_HEADER_BYTES = _SECTOR_BYTES * 2
_REGION_NAME = re.compile(r"^r\.(-?\d+)\.(-?\d+)\.mca$")

# Compression type byte in each chunk payload.
_COMPRESS_GZIP = 1
_COMPRESS_ZLIB = 2
_COMPRESS_NONE = 3
_COMPRESS_LZ4 = 4


@dataclass(frozen=True)
class RegionCoord:
    x: int
    z: int


def parse_region_filename(path: Path) -> RegionCoord | None:
    match = _REGION_NAME.match(path.name)
    if not match:
        return None
    return RegionCoord(int(match.group(1)), int(match.group(2)))


def iter_region_files(region_dir: Path) -> Iterator[tuple[Path, RegionCoord]]:
    for path in sorted(region_dir.glob("r.*.*.mca")):
        coord = parse_region_filename(path)
        if coord is not None:
            yield path, coord


def _decompress_chunk(compression: int, payload: bytes) -> bytes:
    if compression == _COMPRESS_ZLIB:
        return zlib.decompress(payload)
    if compression == _COMPRESS_GZIP:
        return zlib.decompress(payload, wbits=16 + zlib.MAX_WBITS)
    if compression == _COMPRESS_NONE:
        return payload
    if compression == _COMPRESS_LZ4:
        # Minecraft stores uncompressed length as a little-endian int prefix.
        if len(payload) < 4:
            raise ValueError("LZ4 chunk payload too short")
        uncompressed_size = struct.unpack_from("<I", payload, 0)[0]
        return lz4.block.decompress(payload[4:], uncompressed_size=uncompressed_size)
    raise ValueError(f"Unsupported chunk compression type: {compression}")


class RegionFile:
    """Read-only view of one .mca file."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.coord = parse_region_filename(path)
        if self.coord is None:
            raise ValueError(f"Not a region filename: {path.name}")

    def iter_chunk_nbt(self) -> Iterator[tuple[int, int, NamedTag]]:
        """
        Yield (local_cx, local_cz, named_tag) for every present chunk.

        local_cx/local_cz are 0..31 within this region file.
        """
        # Entire file read under a single rb open; no writes possible.
        with self.path.open("rb") as fh:
            data = fh.read()

        if len(data) < _HEADER_BYTES:
            return

        for index in range(1024):
            loc_offset = index * 4
            entry = struct.unpack_from(">I", data, loc_offset)[0]
            sector_offset = entry >> 8
            sector_count = entry & 0xFF
            if sector_offset == 0 or sector_count == 0:
                continue

            local_cx = index & 31
            local_cz = index >> 5
            byte_offset = sector_offset * _SECTOR_BYTES
            if byte_offset + 5 > len(data):
                continue

            length = struct.unpack_from(">I", data, byte_offset)[0]
            compression = data[byte_offset + 4]
            # length includes the compression byte.
            payload_start = byte_offset + 5
            payload_end = byte_offset + 4 + length
            if length < 1 or payload_end > len(data):
                continue

            try:
                raw = _decompress_chunk(compression, data[payload_start:payload_end])
                # Chunks are already decompressed; amulet-nbt should not inflate again.
                named = load_nbt(raw, compressed=False)
            except Exception:
                # Corrupt / unsupported chunk — skip rather than abort the whole map.
                continue

            yield local_cx, local_cz, named


def chunk_world_origin(region: RegionCoord, local_cx: int, local_cz: int) -> tuple[int, int]:
    """Block-coordinate origin (min x, min z) of a chunk."""
    cx = region.x * 32 + local_cx
    cz = region.z * 32 + local_cz
    return cx * 16, cz * 16
