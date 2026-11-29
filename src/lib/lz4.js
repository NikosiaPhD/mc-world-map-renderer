/**
 * LZ4 block decoder (from node-lz4 / Pierre Curto, MIT).
 * Minecraft prepends a 4-byte little-endian uncompressed size.
 */

export function decodeLz4Block(input, output, sIdx = 0, eIdx = input.length) {
  let i = sIdx;
  let j = 0;

  while (i < eIdx) {
    const token = input[i++];

    let literalsLength = token >> 4;
    if (literalsLength > 0) {
      if (literalsLength === 15) {
        let l;
        do {
          l = input[i++];
          literalsLength += l;
        } while (l === 255);
      }
      const end = i + literalsLength;
      while (i < end) {
        output[j++] = input[i++];
      }
      if (i === eIdx) {
        return j;
      }
    }

    if (i + 2 > eIdx) {
      return j;
    }

    const offset = input[i++] | (input[i++] << 8);
    if (offset === 0 || offset > j) {
      return -(i - 2);
    }

    let matchLength = token & 0xf;
    if (matchLength === 15) {
      let l;
      do {
        l = input[i++];
        matchLength += l;
      } while (l === 255);
    }
    matchLength += 4;

    let pos = j - offset;
    const end = j + matchLength;
    while (j < end) {
      output[j++] = output[pos++];
    }
  }

  return j;
}

/** Decompress Minecraft LZ4 chunk payload (size prefix + block). */
export function decompressMinecraftLz4(payload) {
  if (payload.length < 4) {
    throw new Error("LZ4 chunk payload too short");
  }
  const uncompressedSize =
    payload[0] | (payload[1] << 8) | (payload[2] << 16) | (payload[3] << 24);
  const output = new Uint8Array(uncompressedSize);
  const written = decodeLz4Block(payload, output, 4);
  if (written < 0) {
    throw new Error("LZ4 decompress failed");
  }
  return written === uncompressedSize ? output : output.subarray(0, written);
}
