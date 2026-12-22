import { concat, findBox, parseBoxes, type Box } from "./isobmff";
import type { SegmentedStream, TimeSpan } from "./internal";

// A DASH on-demand MP4 is `ftyp`, `moov`, a `sidx` mapping every subsegment to
// its byte range and time, then the `moof`/`mdat` fragments. Reading the index
// first lets a clip fetch only the fragments that cover it.

type ByteReader = (from: number, to: number) => Promise<Uint8Array>;
type Subsegment = TimeSpan & { offset: number; size: number };

const INDEX_PROBE_BYTES = 64 * 1024;

export async function dashStream(read: ByteReader, totalBytes: number): Promise<SegmentedStream> {
  let head: Uint8Array = new Uint8Array(0);
  for (let length = INDEX_PROBE_BYTES; ; length *= 4) {
    const target = Math.min(length, totalBytes);
    if (target > head.length) {
      const next = await read(head.length, target - 1);
      head = head.length === 0 ? next : concat([head, next]);
    }
    const boxes = parseBoxes(head);
    const moov = findBox(boxes, "moov");
    const sidx = findBox(boxes, "sidx");
    if (moov && sidx) {
      const init = head.slice(0, moov.end);
      const subsegments = parseSidx(head, sidx);
      return {
        spans: subsegments,
        fetch: async ({ first, last }) => {
          const end = subsegments[last];
          return concat([init, await read(subsegments[first].offset, end.offset + end.size - 1)]);
        },
      };
    }
    if (target >= totalBytes) {
      throw new Error("DASH stream has no segment index");
    }
  }
}

function parseSidx(data: Uint8Array, sidx: Box): Subsegment[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const legacy = data[sidx.dataStart] === 0;
  const timescale = view.getUint32(sidx.dataStart + 8);
  let cursor = sidx.dataStart + 12;
  let time = legacy ? view.getUint32(cursor) : Number(view.getBigUint64(cursor));
  let offset = sidx.end + (legacy ? view.getUint32(cursor + 4) : Number(view.getBigUint64(cursor + 8)));
  cursor += legacy ? 8 : 16;
  const references = view.getUint16(cursor + 2);
  cursor += 4;
  const subsegments: Subsegment[] = [];
  for (let index = 0; index < references; index += 1, cursor += 12) {
    const reference = view.getUint32(cursor);
    if (reference >>> 31 === 1) {
      throw new Error("Hierarchical DASH segment indexes are not supported");
    }
    const size = reference & 0x7fffffff;
    const duration = view.getUint32(cursor + 4);
    subsegments.push({ offset, size, start: time / timescale, end: (time + duration) / timescale });
    offset += size;
    time += duration;
  }
  if (subsegments.length === 0) {
    throw new Error("DASH segment index is empty");
  }
  return subsegments;
}
