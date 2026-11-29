import { AIR_IDS } from "./colors.js";

function normalizeBlockId(name) {
  return name.includes(":") ? name : `minecraft:${name}`;
}

function rootCompound(named) {
  const root = named.value;
  if (!("sections" in root) && root.Level && typeof root.Level === "object") {
    return root.Level;
  }
  return root;
}

function unpackPackedIndices(data, count, bits) {
  if (!data || bits <= 0) return new Array(count).fill(0);
  const perLong = Math.floor(64 / bits);
  const mask = (1n << BigInt(bits)) - 1n;
  const out = [];
  for (let li = 0; li < data.length && out.length < count; li++) {
    let unsigned = BigInt.asUintN(64, data[li]);
    for (let i = 0; i < perLong && out.length < count; i++) {
      out.push(Number((unsigned >> BigInt(i * bits)) & mask));
    }
  }
  while (out.length < count) out.push(0);
  return out;
}

function packedIndexAt(data, index, bits) {
  const perLong = Math.floor(64 / bits);
  const longIndex = Math.floor(index / perLong);
  if (longIndex < 0 || longIndex >= data.length) return 0;
  const offset = index % perLong;
  const unsigned = BigInt.asUintN(64, data[longIndex]);
  const mask = (1n << BigInt(bits)) - 1n;
  return Number((unsigned >> BigInt(offset * bits)) & mask);
}

function inferHeightmapBits(numLongs, count = 256) {
  for (let bits = 1; bits < 32; bits++) {
    const perLong = Math.floor(64 / bits);
    if (perLong <= 0) continue;
    if (Math.ceil(count / perLong) === numLongs) return bits;
  }
  return 9;
}

function chunkYPos(root, fallback) {
  if (root.yPos !== undefined && root.yPos !== null) return Number(root.yPos);
  return fallback;
}

function decodeHeightmap(heightmaps, yPos) {
  let raw = heightmaps.WORLD_SURFACE;
  if (!(raw instanceof BigInt64Array)) raw = heightmaps.WORLD_SURFACE_WG;
  if (!(raw instanceof BigInt64Array)) return null;

  const bits = inferHeightmapBits(raw.length);
  const entries = unpackPackedIndices(raw, 256, bits);
  const minBlockY = yPos * 16;
  return entries.map((entry) => minBlockY - 1 + entry);
}

function readPalette(paletteTag) {
  if (!Array.isArray(paletteTag)) return ["minecraft:air"];
  return paletteTag.map((entry) => {
    if (!entry || typeof entry !== "object") return "minecraft:air";
    const name = entry.Name ?? entry.name;
    if (name == null) return "minecraft:air";
    return normalizeBlockId(String(name));
  });
}

class SectionView {
  constructor(palette, data, bits) {
    this.palette = palette;
    this.data = data;
    this.bits = bits;
  }

  blockAt(x, y, z) {
    const localY = y & 15;
    if (this.palette.length === 1 || !this.data) return this.palette[0];
    const index = (localY << 8) | (z << 4) | x;
    const pi = packedIndexAt(this.data, index, this.bits);
    if (pi < 0 || pi >= this.palette.length) return "minecraft:air";
    return this.palette[pi];
  }
}

function parseSection(section) {
  let paletteTag;
  let dataTag;
  if (section.block_states && typeof section.block_states === "object") {
    paletteTag = section.block_states.palette;
    dataTag = section.block_states.data;
  } else {
    paletteTag = section.Palette ?? section.palette;
    dataTag = section.BlockStates ?? section.data;
  }
  if (!Array.isArray(paletteTag) || paletteTag.length === 0) return null;
  const palette = readPalette(paletteTag);
  if (palette.length === 1) return new SectionView(palette, null, 0);
  const bits = Math.max(4, Math.ceil(Math.log2(palette.length)));
  if (!(dataTag instanceof BigInt64Array)) return null;
  return new SectionView(palette, dataTag, bits);
}

class LazySections {
  constructor(root) {
    this._raw = new Map();
    this._decoded = new Map();
    const sectionsTag = root.sections ?? root.Sections;
    if (!Array.isArray(sectionsTag)) return;
    for (const section of sectionsTag) {
      if (!section || typeof section !== "object") continue;
      if (section.Y === undefined || section.Y === null) continue;
      this._raw.set(Number(section.Y), section);
    }
  }

  get size() {
    return this._raw.size;
  }

  get sectionYs() {
    return [...this._raw.keys()];
  }

  get(sectionY) {
    if (this._decoded.has(sectionY)) return this._decoded.get(sectionY);
    const raw = this._raw.get(sectionY);
    if (!raw) {
      this._decoded.set(sectionY, null);
      return null;
    }
    const view = parseSection(raw);
    this._decoded.set(sectionY, view);
    return view;
  }

  blockAt(x, y, z) {
    const view = this.get(y >> 4);
    if (!view) return "minecraft:air";
    return view.blockAt(x, y, z);
  }

  scanColumnTop(x, z) {
    const ys = [...this._raw.keys()].sort((a, b) => b - a);
    for (const sy of ys) {
      const view = this.get(sy);
      if (!view) continue;
      for (let localY = 15; localY >= 0; localY--) {
        const y = sy * 16 + localY;
        const block = view.blockAt(x, y, z);
        if (!AIR_IDS.has(block)) return block;
      }
    }
    return "minecraft:air";
  }
}

/** Return 256 block ids for the chunk surface, indexed as x + 16*z. */
export function surfaceBlocks(named) {
  const root = rootCompound(named);
  const sections = new LazySections(root);
  if (!sections.size) return new Array(256).fill("minecraft:air");

  const yPos = chunkYPos(root, Math.min(...sections.sectionYs));
  const minBlockY = yPos * 16;

  let heights = null;
  const heightmaps = root.Heightmaps ?? root.heightmaps;
  if (heightmaps && typeof heightmaps === "object") {
    heights = decodeHeightmap(heightmaps, yPos);
  }

  const blocks = [];
  if (heights) {
    const needed = new Set();
    for (const y of heights) {
      if (y >= minBlockY) needed.add(y >> 4);
    }
    for (const sy of needed) sections.get(sy);

    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        const y = heights[x + 16 * z];
        if (y < minBlockY) {
          blocks.push("minecraft:air");
          continue;
        }
        let block = sections.blockAt(x, y, z);
        if (AIR_IDS.has(block)) block = sections.scanColumnTop(x, z);
        blocks.push(block);
      }
    }
  } else {
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        blocks.push(sections.scanColumnTop(x, z));
      }
    }
  }
  return blocks;
}
