import { decompressMinecraftLz4 } from "./lz4.js";
import { parseNbt } from "./nbt.js";
import { surfaceBlocks } from "./surface.js";
import { colorFor, UNEXPLORED_RGB } from "./colors.js";

const SECTOR_BYTES = 4096;
const HEADER_BYTES = SECTOR_BYTES * 2;
const REGION_NAME = /^r\.(-?\d+)\.(-?\d+)\.mca$/i;

const COMPRESS_GZIP = 1;
const COMPRESS_ZLIB = 2;
const COMPRESS_NONE = 3;
const COMPRESS_LZ4 = 4;

/** Region tile is 32×32 chunks × 16 blocks = 512×512 pixels. */
export const REGION_PIXELS = 512;

export function parseRegionFilename(name) {
  const match = REGION_NAME.exec(name);
  if (!match) return null;
  return { x: Number(match[1]), z: Number(match[2]), name };
}

async function inflateWith(format, payload) {
  const stream = new DecompressionStream(format);
  const blob = new Blob([payload]);
  const decompressed = blob.stream().pipeThrough(stream);
  return new Uint8Array(await new Response(decompressed).arrayBuffer());
}

async function decompressChunk(compression, payload) {
  if (compression === COMPRESS_ZLIB) {
    try {
      return await inflateWith("deflate", payload);
    } catch {
      // Some tools write raw deflate despite the zlib type byte.
      return inflateWith("deflate-raw", payload);
    }
  }
  if (compression === COMPRESS_GZIP) return inflateWith("gzip", payload);
  if (compression === COMPRESS_NONE) return payload;
  if (compression === COMPRESS_LZ4) return decompressMinecraftLz4(payload);
  throw new Error(`Unsupported compression: ${compression}`);
}

/**
 * Read one .mca ArrayBuffer and paint a 512×512 RGBA ImageData.
 * Unexplored columns stay transparent black (alpha 0) so seams don't cover.
 * Explored pixels use alpha 255.
 */
export async function renderRegionTile(buffer, regionX, regionZ) {
  const data = new Uint8Array(buffer);
  const pixels = new Uint8ClampedArray(REGION_PIXELS * REGION_PIXELS * 4);
  // Transparent black by default.
  let chunkCount = 0;

  if (data.length < HEADER_BYTES) {
    return {
      regionX,
      regionZ,
      imageData: new ImageData(pixels, REGION_PIXELS, REGION_PIXELS),
      chunkCount: 0,
    };
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  for (let index = 0; index < 1024; index++) {
    const entry = view.getUint32(index * 4, false);
    const sectorOffset = entry >>> 8;
    const sectorCount = entry & 0xff;
    if (sectorOffset === 0 || sectorCount === 0) continue;

    const localCx = index & 31;
    const localCz = index >>> 5;
    const byteOffset = sectorOffset * SECTOR_BYTES;
    if (byteOffset + 5 > data.length) continue;

    const length = view.getUint32(byteOffset, false);
    const compression = data[byteOffset + 4];
    const payloadStart = byteOffset + 5;
    const payloadEnd = byteOffset + 4 + length;
    if (length < 1 || payloadEnd > data.length) continue;

    let named;
    try {
      const raw = await decompressChunk(
        compression,
        data.subarray(payloadStart, payloadEnd),
      );
      named = parseNbt(raw);
    } catch {
      continue;
    }

    let blocks;
    try {
      blocks = surfaceBlocks(named);
    } catch {
      continue;
    }

    chunkCount++;
    const basePx = localCx * 16;
    const basePz = localCz * 16;

    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        const block = blocks[x + 16 * z];
        const [r, g, b] = colorFor(block);
        const px = basePx + x;
        const pz = basePz + z;
        const i = (pz * REGION_PIXELS + px) * 4;
        pixels[i] = r;
        pixels[i + 1] = g;
        pixels[i + 2] = b;
        pixels[i + 3] = 255;
      }
    }
  }

  // Fill remaining unexplored with opaque black for the tile PNG look.
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] === 0) {
      pixels[i] = UNEXPLORED_RGB[0];
      pixels[i + 1] = UNEXPLORED_RGB[1];
      pixels[i + 2] = UNEXPLORED_RGB[2];
      pixels[i + 3] = 255;
    }
  }

  return {
    regionX,
    regionZ,
    imageData: new ImageData(pixels, REGION_PIXELS, REGION_PIXELS),
    chunkCount,
  };
}
