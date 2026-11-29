/**
 * Minimal big-endian NBT reader for Java Edition chunk payloads.
 * Returns plain JS values: compounds as objects, lists as arrays,
 * long arrays as BigInt64Array.
 */

const TAG_END = 0;
const TAG_BYTE = 1;
const TAG_SHORT = 2;
const TAG_INT = 3;
const TAG_LONG = 4;
const TAG_FLOAT = 5;
const TAG_DOUBLE = 6;
const TAG_BYTE_ARRAY = 7;
const TAG_STRING = 8;
const TAG_LIST = 9;
const TAG_COMPOUND = 10;
const TAG_INT_ARRAY = 11;
const TAG_LONG_ARRAY = 12;

class NbtReader {
  constructor(bytes) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.bytes = bytes;
    this.offset = 0;
  }

  u8() {
    return this.view.getUint8(this.offset++);
  }

  i8() {
    return this.view.getInt8(this.offset++);
  }

  i16() {
    const v = this.view.getInt16(this.offset, false);
    this.offset += 2;
    return v;
  }

  i32() {
    const v = this.view.getInt32(this.offset, false);
    this.offset += 4;
    return v;
  }

  i64() {
    const v = this.view.getBigInt64(this.offset, false);
    this.offset += 8;
    return v;
  }

  f32() {
    const v = this.view.getFloat32(this.offset, false);
    this.offset += 4;
    return v;
  }

  f64() {
    const v = this.view.getFloat64(this.offset, false);
    this.offset += 8;
    return v;
  }

  string() {
    const len = this.view.getUint16(this.offset, false);
    this.offset += 2;
    const slice = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return new TextDecoder("utf-8").decode(slice);
  }

  payload(type) {
    switch (type) {
      case TAG_BYTE:
        return this.i8();
      case TAG_SHORT:
        return this.i16();
      case TAG_INT:
        return this.i32();
      case TAG_LONG:
        return this.i64();
      case TAG_FLOAT:
        return this.f32();
      case TAG_DOUBLE:
        return this.f64();
      case TAG_BYTE_ARRAY: {
        const n = this.i32();
        const out = this.bytes.subarray(this.offset, this.offset + n);
        this.offset += n;
        return out;
      }
      case TAG_STRING:
        return this.string();
      case TAG_LIST: {
        const itemType = this.u8();
        const n = this.i32();
        const list = new Array(n);
        for (let i = 0; i < n; i++) {
          list[i] = this.payload(itemType);
        }
        return list;
      }
      case TAG_COMPOUND: {
        const obj = Object.create(null);
        for (;;) {
          const t = this.u8();
          if (t === TAG_END) break;
          const name = this.string();
          obj[name] = this.payload(t);
        }
        return obj;
      }
      case TAG_INT_ARRAY: {
        const n = this.i32();
        const out = new Int32Array(n);
        for (let i = 0; i < n; i++) out[i] = this.i32();
        return out;
      }
      case TAG_LONG_ARRAY: {
        const n = this.i32();
        const out = new BigInt64Array(n);
        for (let i = 0; i < n; i++) out[i] = this.i64();
        return out;
      }
      default:
        throw new Error(`Unsupported NBT type: ${type}`);
    }
  }

  /** Parse a named tag; returns { name, value } where value is the root compound. */
  readNamed() {
    const type = this.u8();
    if (type !== TAG_COMPOUND) {
      throw new Error(`Expected root compound, got type ${type}`);
    }
    const name = this.string();
    const value = this.payload(TAG_COMPOUND);
    return { name, value };
  }
}

export function parseNbt(bytes) {
  return new NbtReader(bytes).readNamed();
}
