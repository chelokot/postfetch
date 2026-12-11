import { buildBox, childBoxes, concat, findBox, parseBoxes, readU32, sliceBox, writeU32, type Box } from "./isobmff";

// Trims a single-track fragmented MP4 to a window measured from its first
// sample, at sample granularity. Kept samples stay in place inside each `mdat`;
// only `tfdt` and `trun` are rewritten, so no media is copied or re-encoded.

type Defaults = { duration: number; size: number };
type Samples = { durations: number[]; sizes: number[]; entries: Uint8Array[] };

const TRUN_DATA_OFFSET = 0x1;
const TRUN_FIRST_SAMPLE_FLAGS = 0x4;
const TRUN_DURATION = 0x100;
const TRUN_SIZE = 0x200;
const TRUN_ENTRY_FIELDS = [0x100, 0x200, 0x400, 0x800];
const TFHD_BASE_DATA_OFFSET = 0x1;
const TFHD_OPTIONAL_FIELDS = [
  { flag: 0x1, bytes: 8 },
  { flag: 0x2, bytes: 4 },
  { flag: 0x8, bytes: 4 },
  { flag: 0x10, bytes: 4 },
  { flag: 0x20, bytes: 4 },
];

export function trimFragments(data: Uint8Array, start: number, duration: number): Uint8Array {
  const top = parseBoxes(data);
  const ftyp = findBox(top, "ftyp");
  const moov = findBox(top, "moov");
  if (!ftyp || !moov) {
    throw new Error("not a fragmented MP4");
  }
  const { timescale, defaults } = trackInfo(data, moov);
  const windowStart = start * timescale;
  const windowEnd = (start + duration) * timescale;
  const parts: Uint8Array[] = [sliceBox(data, ftyp), sliceBox(data, moov)];
  let origin: number | undefined;
  for (let index = 0; index < top.length; index += 1) {
    const moof = top[index];
    const mdat = top[index + 1];
    if (moof.type !== "moof") {
      continue;
    }
    if (!mdat || mdat.type !== "mdat") {
      throw new Error("fragment without mdat");
    }
    const fragment = readFragment(data, moof, defaults);
    origin ??= fragment.time;
    let time = fragment.time - origin;
    let first = fragment.samples.durations.length;
    let last = 0;
    fragment.samples.durations.forEach((sampleDuration, sample) => {
      if (time + sampleDuration > windowStart && time < windowEnd) {
        first = Math.min(first, sample);
        last = sample + 1;
      }
      time += sampleDuration;
    });
    if (first >= last) {
      continue;
    }
    const whole = first === 0 && last === fragment.samples.durations.length;
    parts.push(whole ? sliceBox(data, moof) : trimmedMoof(data, fragment, first, last), data.subarray(mdat.start, mdat.end));
  }
  return concat(parts);
}

function trackInfo(data: Uint8Array, moov: Box): { timescale: number; defaults: Defaults } {
  const moovChildren = childBoxes(data, moov);
  const trak = findBox(moovChildren, "trak");
  const mdia = trak ? findBox(childBoxes(data, trak), "mdia") : undefined;
  const mdhd = mdia ? findBox(childBoxes(data, mdia), "mdhd") : undefined;
  const mvex = findBox(moovChildren, "mvex");
  const trex = mvex ? findBox(childBoxes(data, mvex), "trex") : undefined;
  if (!mdhd || !trex) {
    throw new Error("MP4 is not fragmented (no mdhd/trex)");
  }
  const timescale = readU32(data, mdhd.dataStart + (data[mdhd.dataStart] === 1 ? 20 : 12));
  return { timescale, defaults: { duration: readU32(data, trex.dataStart + 12), size: readU32(data, trex.dataStart + 16) } };
}

function readFragment(data: Uint8Array, moof: Box, trackDefaults: Defaults) {
  const moofChildren = childBoxes(data, moof);
  const mfhd = findBox(moofChildren, "mfhd");
  const traf = findBox(moofChildren, "traf");
  const trafChildren = traf ? childBoxes(data, traf) : [];
  const tfhd = findBox(trafChildren, "tfhd");
  const tfdt = findBox(trafChildren, "tfdt");
  const truns = trafChildren.filter((box) => box.type === "trun");
  if (!mfhd || !tfhd || !tfdt || truns.length !== 1) {
    throw new Error("fragment needs mfhd, tfhd, tfdt and a single trun");
  }
  const trun = truns[0];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const time = data[tfdt.dataStart] === 1 ? Number(view.getBigUint64(tfdt.dataStart + 4)) : view.getUint32(tfdt.dataStart + 4);
  const trunFlags = readU32(data, trun.dataStart) & 0xffffff;
  if ((trunFlags & TRUN_DATA_OFFSET) === 0 || (readU32(data, tfhd.dataStart) & TFHD_BASE_DATA_OFFSET) !== 0) {
    throw new Error("fragment data must be addressed relative to its moof");
  }
  const defaults = fragmentDefaults(data, tfhd, trackDefaults);
  const count = readU32(data, trun.dataStart + 4);
  const dataOffset = view.getInt32(trun.dataStart + 8);
  const entryStart = trun.dataStart + 12 + ((trunFlags & TRUN_FIRST_SAMPLE_FLAGS) !== 0 ? 4 : 0);
  const entryBytes = 4 * TRUN_ENTRY_FIELDS.filter((field) => (trunFlags & field) !== 0).length;
  const samples: Samples = { durations: [], sizes: [], entries: [] };
  for (let sample = 0; sample < count; sample += 1) {
    const entry = entryStart + sample * entryBytes;
    const sizeAt = entry + ((trunFlags & TRUN_DURATION) !== 0 ? 4 : 0);
    samples.durations.push((trunFlags & TRUN_DURATION) !== 0 ? readU32(data, entry) : defaults.duration);
    samples.sizes.push((trunFlags & TRUN_SIZE) !== 0 ? readU32(data, sizeAt) : defaults.size);
    samples.entries.push(data.subarray(entry, entry + entryBytes));
  }
  return { moof, mfhd, tfhd, time, trunVersion: data[trun.dataStart], trunFlags, dataOffset, samples };
}

function fragmentDefaults(data: Uint8Array, tfhd: Box, trackDefaults: Defaults): Defaults {
  const flags = readU32(data, tfhd.dataStart) & 0xffffff;
  const defaults = { ...trackDefaults };
  let cursor = tfhd.dataStart + 8;
  for (const { flag, bytes } of TFHD_OPTIONAL_FIELDS) {
    if ((flags & flag) === 0) {
      continue;
    }
    if (flag === 0x8) {
      defaults.duration = readU32(data, cursor);
    } else if (flag === 0x10) {
      defaults.size = readU32(data, cursor);
    }
    cursor += bytes;
  }
  return defaults;
}

function trimmedMoof(data: Uint8Array, fragment: ReturnType<typeof readFragment>, first: number, last: number): Uint8Array {
  const skipped = (values: number[]) => values.slice(0, first).reduce((total, value) => total + value, 0);
  const tfdtPayload = new Uint8Array(12);
  const tfdtView = new DataView(tfdtPayload.buffer);
  tfdtView.setUint32(0, 1 << 24);
  tfdtView.setBigUint64(4, BigInt(fragment.time + skipped(fragment.samples.durations)));
  const tfdt = buildBox("tfdt", tfdtPayload);
  const trunHeader = new Uint8Array(12);
  writeU32(trunHeader, 0, (fragment.trunVersion << 24) | (fragment.trunFlags & ~TRUN_FIRST_SAMPLE_FLAGS));
  writeU32(trunHeader, 4, last - first);
  const trun = buildBox("trun", concat([trunHeader, ...fragment.samples.entries.slice(first, last)]));
  const tfhd = sliceBox(data, fragment.tfhd);
  const moof = buildBox("moof", concat([sliceBox(data, fragment.mfhd), buildBox("traf", concat([tfhd, tfdt, trun]))]));
  const shrink = (fragment.moof.end - fragment.moof.start) - moof.length;
  const dataOffsetAt = moof.length - trun.length + 16;
  new DataView(moof.buffer).setInt32(dataOffsetAt, fragment.dataOffset + skipped(fragment.samples.sizes) - shrink);
  return moof;
}
