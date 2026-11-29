"""Guards so we never write into (or confuse with) the world folder."""

from __future__ import annotations

from pathlib import Path


def resolve_world_root(path: Path) -> Path:
    """Return the world root, accepting either the world or a region/ folder."""
    path = path.resolve()
    if not path.exists():
        raise FileNotFoundError(f"Path does not exist: {path}")
    if not path.is_dir():
        raise NotADirectoryError(f"Expected a directory: {path}")
    return path


def assert_output_outside_world(world_root: Path, output_dir: Path) -> Path:
    """Ensure output_dir is not inside world_root (and create it)."""
    world = world_root.resolve()
    output = output_dir.resolve()

    try:
        output.relative_to(world)
    except ValueError:
        pass  # output is outside world — good
    else:
        raise ValueError(
            f"Output directory must not be inside the world folder.\n"
            f"  world:  {world}\n"
            f"  output: {output}"
        )

    output.mkdir(parents=True, exist_ok=True)
    return output


def dimension_region_dir(world_or_region: Path, dimension: str) -> Path:
    """
    Locate the region directory for a dimension.

    Accepts a world root or an already-selected region/ folder.
    """
    root = world_or_region.resolve()

    # Caller already pointed at a folder of .mca files (often named region/).
    if any(root.glob("r.*.*.mca")):
        if dimension != "overworld":
            raise ValueError(
                "A region folder was given; --dimension other than overworld "
                "is not supported in that mode. Pass the world root instead."
            )
        return root

    relative = {
        "overworld": Path("region"),
        "nether": Path("DIM-1") / "region",
        "end": Path("DIM1") / "region",
    }
    if dimension not in relative:
        raise ValueError(f"Unknown dimension: {dimension!r}")

    region_dir = root / relative[dimension]
    if not region_dir.is_dir():
        raise FileNotFoundError(
            f"Region folder not found for dimension {dimension!r}: {region_dir}"
        )
    return region_dir
