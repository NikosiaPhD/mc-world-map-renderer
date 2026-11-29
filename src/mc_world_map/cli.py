"""Command-line entrypoint for the read-only world map renderer."""

from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path

from mc_world_map.render import render_world
from mc_world_map.safety import (
    assert_output_outside_world,
    dimension_region_dir,
    resolve_world_root,
)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mc-map",
        description=(
            "Render a flat 2D map from a Java Edition Minecraft world. "
            "World files are opened read-only; nothing is uploaded."
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    render = sub.add_parser(
        "render",
        help="Scan region files and write map.png / map.json / blocks.npz",
    )
    render.add_argument(
        "world",
        type=Path,
        help="Path to the world folder, or to a region/ directory",
    )
    render.add_argument(
        "-o",
        "--output",
        type=Path,
        required=True,
        help="Output directory (must not be inside the world folder)",
    )
    render.add_argument(
        "--dimension",
        choices=("overworld", "nether", "end"),
        default="overworld",
        help="Dimension to render (default: overworld)",
    )
    render.add_argument(
        "-j",
        "--workers",
        type=int,
        default=None,
        metavar="N",
        help="Parallel region workers (default: CPU count, capped by region file count)",
    )
    render.add_argument(
        "-v",
        "--verbose",
        action="store_true",
        help="Debug logging",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(levelname)s: %(message)s",
    )

    if args.command != "render":
        parser.error(f"Unknown command: {args.command}")

    try:
        world = resolve_world_root(args.world)
        output = assert_output_outside_world(world, args.output)
        region_dir = dimension_region_dir(world, args.dimension)
        logging.info("World:  %s", world)
        logging.info("Region: %s", region_dir)
        logging.info("Output: %s", output)
        workers = args.workers
        if workers is not None and workers < 1:
            raise ValueError("--workers must be >= 1")
        render_world(
            region_dir,
            output,
            dimension=args.dimension,
            world_path=world,
            workers=workers,
        )
    except (FileNotFoundError, NotADirectoryError, ValueError, RuntimeError) as exc:
        logging.error("%s", exc)
        return 1

    logging.info("Done.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
