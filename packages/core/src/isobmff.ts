// A minimal ISO Base Media File Format reader/writer — just enough to remux
// fragmented MP4 (CMAF/DASH) by recombining whole boxes. It never decodes media,
// only walks the box tree and patches a handful of integer fields in place.

export type Box = {
  type: string;
  /** Offset of the box header (its size field). */
  start: number;
  /** Offset just past the box. */
  end: number;
  /** Offset of the box payload (after the size/type, and any 64-bit largesize). */
  dataStart: number;
};

export function parseBoxes(data: Uint8Array, start = 0, end = data.length): Box[] {
  let view: DataView | undefined;
  const boxes: Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = readU32(data, offset);
    const type = String.fromCharCode(data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]);
    let dataStart = offset + 8;
    if (size === 1) {
      if (offset + 16 > end) {
        break;
      }
      view ??= new DataView(data.buffer, data.byteOffset, data.byteLength);
      size = Number(view.getBigUint64(offset + 8));
      dataStart = offset + 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < 8 || offset + size > end) {
      break;
    }
    boxes.push({ type, start: offset, end: offset + size, dataStart });
    offset += size;
  }
  return boxes;
}

export function findBox(boxes: Box[], type: string): Box | undefined {
  return boxes.find((box) => box.type === type);
}

export function childBoxes(data: Uint8Array, box: Box): Box[] {
  return parseBoxes(data, box.dataStart, box.end);
}

/** A standalone copy of a box's bytes, header included. */
export function sliceBox(data: Uint8Array, box: Box): Uint8Array {
  return data.slice(box.start, box.end);
}

export function buildBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  writeU32(out, 0, out.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(payload, 8);
  return out;
}

export function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function readU32(data: Uint8Array, offset: number): number {
  return ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
}

export function writeU32(data: Uint8Array, offset: number, value: number): void {
  data[offset] = (value >>> 24) & 0xff;
  data[offset + 1] = (value >>> 16) & 0xff;
  data[offset + 2] = (value >>> 8) & 0xff;
  data[offset + 3] = value & 0xff;
}

/** The version byte of a full box (the first byte of its payload). */
export function boxVersion(data: Uint8Array, box: Box): number {
  return data[box.dataStart];
}
