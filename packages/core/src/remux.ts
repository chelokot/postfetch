import {
  boxVersion,
  buildBox,
  childBoxes,
  concat,
  findBox,
  parseBoxes,
  readU32,
  sliceBox,
  writeU32,
  type Box,
} from "./isobmff";

type InitInfo = {
  data: Uint8Array;
  ftyp: Box;
  moov: Box;
  trak: Box;
  mvex: Box;
  trackId: number;
};

// A single-track fragmented MP4 (CMAF init segment + moof/mdat fragments), broken
// into the parts a merge needs.
type Source = InitInfo & {
  fragments: { moof: Box; mdat: Box }[];
};

/**
 * Merge a video-only and an audio-only fragmented MP4 into one file with both
 * tracks. The DASH/CMAF streams reddit and YouTube hand out keep video and audio
 * apart; this recombines them without re-encoding — every `moof`/`mdat` pair is
 * copied verbatim (so each `trun` data offset stays valid) and only the track id
 * and fragment sequence number are patched.
 */
export function mergeAudioVideo(video: Uint8Array, audio: Uint8Array): Uint8Array {
  const videoSource = analyze(video);
  const audioSource = analyze(audio);
  const audioTrackId = videoSource.trackId === 1 ? 2 : 1;

  const moov = buildMoov(videoSource, audioSource, audioTrackId);
  const parts: Uint8Array[] = [sliceBox(video, videoSource.ftyp), moov];

  let sequence = 1;
  const fragmentCount = Math.max(videoSource.fragments.length, audioSource.fragments.length);
  for (let index = 0; index < fragmentCount; index += 1) {
    const videoFragment = videoSource.fragments[index];
    if (videoFragment) {
      // The patched moof is a small copy; the (large) mdat is appended as a view,
      // so the trailing concat is the only time sample bytes are copied.
      parts.push(rewriteMoof(video, videoFragment.moof, null, sequence));
      parts.push(video.subarray(videoFragment.mdat.start, videoFragment.mdat.end));
      sequence += 1;
    }
    const audioFragment = audioSource.fragments[index];
    if (audioFragment) {
      parts.push(rewriteMoof(audio, audioFragment.moof, audioTrackId, sequence));
      parts.push(audio.subarray(audioFragment.mdat.start, audioFragment.mdat.end));
      sequence += 1;
    }
  }
  return concat(parts);
}

/**
 * Streamingly merge a video-only and an audio-only fragmented MP4 stream.
 * Reads only the `ftyp` and `moov` init boxes before returning the output
 * `ReadableStream`, then interleaves rewritten `moof`/`mdat` fragment pairs on
 * the fly — producing byte-for-byte identical output to {@link mergeAudioVideo}
 * with near-instant TTFB and O(fragment) memory.
 */
export async function mergeAudioVideoStream(
  videoStream: ReadableStream<Uint8Array>,
  audioStream: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array>> {
  const videoReader = new BoxReader(videoStream);
  const audioReader = new BoxReader(audioStream);

  let videoInit: InitInfo;
  let audioInit: InitInfo;
  try {
    [videoInit, audioInit] = await Promise.all([readInit(videoReader), readInit(audioReader)]);
  } catch (error) {
    await Promise.all([videoReader.cancel(), audioReader.cancel()]);
    throw error;
  }

  const audioTrackId = videoInit.trackId === 1 ? 2 : 1;
  const ftypBytes = sliceBox(videoInit.data, videoInit.ftyp);
  const moovBytes = buildMoov(videoInit, audioInit, audioTrackId);

  let headerSent = false;
  let videoDone = false;
  let audioDone = false;
  let sequence = 1;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!headerSent) {
        headerSent = true;
        controller.enqueue(ftypBytes);
        controller.enqueue(moovBytes);
        return;
      }
      try {
        const [videoFragment, audioFragment] = await Promise.all([
          videoDone ? Promise.resolve(null) : readFragment(videoReader),
          audioDone ? Promise.resolve(null) : readFragment(audioReader),
        ]);
        if (!videoFragment) videoDone = true;
        if (!audioFragment) audioDone = true;

        if (videoFragment) {
          patchMoofInPlace(videoFragment.moof, null, sequence);
          sequence += 1;
          controller.enqueue(videoFragment.moof);
          controller.enqueue(videoFragment.mdat);
        }
        if (audioFragment) {
          patchMoofInPlace(audioFragment.moof, audioTrackId, sequence);
          sequence += 1;
          controller.enqueue(audioFragment.moof);
          controller.enqueue(audioFragment.mdat);
        }
        if (videoDone && audioDone) {
          if (sequence === 1) {
            throw new Error("MP4 has no fragments");
          }
          controller.close();
        }
      } catch (error) {
        await Promise.all([videoReader.cancel(), audioReader.cancel()]);
        controller.error(error);
      }
    },
    async cancel() {
      await Promise.all([videoReader.cancel(), audioReader.cancel()]);
    },
  });
}

class BoxReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly queue: Uint8Array[] = [];
  private headOffset = 0;
  private available = 0;
  private eof = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => {});
  }

  private async ensure(bytesNeeded: number): Promise<boolean> {
    while (this.available < bytesNeeded && !this.eof) {
      const { done, value } = await this.reader.read();
      if (done) {
        this.eof = true;
        break;
      }
      if (value.byteLength > 0) {
        this.queue.push(value);
        this.available += value.byteLength;
      }
    }
    return this.available >= bytesNeeded;
  }

  private take(count: number): Uint8Array {
    if (count === 0) return new Uint8Array(0);
    const first = this.queue[0];
    const firstRemaining = first.byteLength - this.headOffset;
    if (firstRemaining >= count) {
      const slice = first.subarray(this.headOffset, this.headOffset + count);
      this.headOffset += count;
      this.available -= count;
      if (this.headOffset === first.byteLength) {
        this.queue.shift();
        this.headOffset = 0;
      }
      return slice;
    }
    const out = new Uint8Array(count);
    let written = 0;
    while (written < count) {
      const head = this.queue[0];
      const avail = head.byteLength - this.headOffset;
      const takeNow = Math.min(avail, count - written);
      out.set(head.subarray(this.headOffset, this.headOffset + takeNow), written);
      written += takeNow;
      this.headOffset += takeNow;
      this.available -= takeNow;
      if (this.headOffset === head.byteLength) {
        this.queue.shift();
        this.headOffset = 0;
      }
    }
    return out;
  }

  private async takeRemaining(): Promise<Uint8Array> {
    while (!this.eof) {
      const { done, value } = await this.reader.read();
      if (done) {
        this.eof = true;
        break;
      }
      if (value.byteLength > 0) {
        this.queue.push(value);
        this.available += value.byteLength;
      }
    }
    return this.take(this.available);
  }

  async nextBox(): Promise<{ bytes: Uint8Array; type: string } | null> {
    if (!(await this.ensure(8))) {
      return null;
    }
    const header = this.take(8);
    let size = readU32(header, 0);
    const type = String.fromCharCode(header[4], header[5], header[6], header[7]);
    if (size === 1) {
      if (!(await this.ensure(8))) {
        throw new Error("Truncated 64-bit MP4 box header");
      }
      const ext = this.take(8);
      const view = new DataView(ext.buffer, ext.byteOffset, ext.byteLength);
      size = Number(view.getBigUint64(0));
      if (size < 16 || !Number.isSafeInteger(size)) {
        throw new Error("Invalid 64-bit MP4 box size");
      }
      const bodySize = size - 16;
      if (!(await this.ensure(bodySize))) {
        throw new Error("Truncated MP4 box");
      }
      const body = this.take(bodySize);
      const out = new Uint8Array(size);
      out.set(header, 0);
      out.set(ext, 8);
      out.set(body, 16);
      return { bytes: out, type };
    }
    if (size === 0) {
      const rest = await this.takeRemaining();
      const out = new Uint8Array(8 + rest.byteLength);
      out.set(header, 0);
      out.set(rest, 8);
      writeU32(out, 0, out.byteLength);
      return { bytes: out, type };
    }
    if (size < 8) {
      throw new Error("Invalid MP4 box size");
    }
    const bodySize = size - 8;
    if (!(await this.ensure(bodySize))) {
      throw new Error("Truncated MP4 box");
    }
    const body = this.take(bodySize);
    const out = new Uint8Array(size);
    out.set(header, 0);
    out.set(body, 8);
    return { bytes: out, type };
  }
}

async function readInit(reader: BoxReader): Promise<InitInfo> {
  let ftypBytes: Uint8Array | undefined;
  let moovBytes: Uint8Array | undefined;
  while (!ftypBytes || !moovBytes) {
    const box = await reader.nextBox();
    if (!box) break;
    if (box.type === "ftyp" && !ftypBytes) {
      ftypBytes = box.bytes;
    } else if (box.type === "moov" && !moovBytes) {
      moovBytes = box.bytes;
    } else if (box.type === "moof") {
      break;
    }
  }
  if (!ftypBytes || !moovBytes) {
    throw new Error("not a fragmented MP4");
  }
  const data = concat([ftypBytes, moovBytes]);
  const top = parseBoxes(data);
  return parseInitBoxes(data, top);
}

async function readFragment(reader: BoxReader): Promise<{ mdat: Uint8Array; moof: Uint8Array } | null> {
  while (true) {
    const box = await reader.nextBox();
    if (!box) return null;
    if (box.type !== "moof") continue;
    const mdat = await reader.nextBox();
    if (!mdat || mdat.type !== "mdat") {
      throw new Error("fragment without mdat");
    }
    return { mdat: mdat.bytes, moof: box.bytes };
  }
}

function parseInitBoxes(data: Uint8Array, top: Box[]): InitInfo {
  const ftyp = findBox(top, "ftyp");
  const moov = findBox(top, "moov");
  if (!ftyp || !moov) {
    throw new Error("not a fragmented MP4");
  }
  const moovChildren = childBoxes(data, moov);
  const trak = findBox(moovChildren, "trak");
  const mvex = findBox(moovChildren, "mvex");
  if (!trak || !mvex) {
    throw new Error("MP4 is not fragmented (no trak/mvex)");
  }
  const tkhd = findBox(childBoxes(data, trak), "tkhd");
  if (!tkhd) {
    throw new Error("track header not found");
  }
  return { data, ftyp, moov, trak, mvex, trackId: trackHeaderId(data, tkhd) };
}

function analyze(data: Uint8Array): Source {
  const top = parseBoxes(data);
  const init = parseInitBoxes(data, top);
  const fragments: { moof: Box; mdat: Box }[] = [];
  for (let index = 0; index < top.length; index += 1) {
    if (top[index].type === "moof") {
      const mdat = top[index + 1];
      if (!mdat || mdat.type !== "mdat") {
        throw new Error("fragment without mdat");
      }
      fragments.push({ moof: top[index], mdat });
    }
  }
  if (fragments.length === 0) {
    throw new Error("MP4 has no fragments");
  }
  return { ...init, fragments };
}

// next_track_ID is the last uint32 of mvhd; track_ID sits after the version-sized
// creation/modification timestamps in tkhd.
function trackHeaderId(data: Uint8Array, tkhd: Box): number {
  return readU32(data, tkhd.dataStart + (boxVersion(data, tkhd) === 1 ? 20 : 12));
}

function buildMoov(video: InitInfo, audio: InitInfo, audioTrackId: number): Uint8Array {
  const moovChildren = childBoxes(video.data, video.moov);
  const mvhd = patchedMvhd(video, audioTrackId);
  const meta = findBox(moovChildren, "meta");
  const videoTrak = sliceBox(video.data, video.trak);
  const audioTrak = retrackTrak(sliceBox(audio.data, audio.trak), audioTrackId);
  const mvex = buildMvex(video, audio, audioTrackId);

  const children = [mvhd];
  if (meta) {
    children.push(sliceBox(video.data, meta));
  }
  children.push(videoTrak, audioTrak, mvex);
  return buildBox("moov", concat(children));
}

function patchedMvhd(video: InitInfo, audioTrackId: number): Uint8Array {
  const mvhd = findBox(childBoxes(video.data, video.moov), "mvhd");
  if (!mvhd) {
    throw new Error("movie header not found");
  }
  const copy = sliceBox(video.data, mvhd);
  writeU32(copy, copy.length - 4, Math.max(video.trackId, audioTrackId) + 1);
  return copy;
}

function buildMvex(video: InitInfo, audio: InitInfo, audioTrackId: number): Uint8Array {
  const videoMvex = childBoxes(video.data, video.mvex);
  const mehd = findBox(videoMvex, "mehd");
  const videoTrex = findBox(videoMvex, "trex");
  const audioTrex = findBox(childBoxes(audio.data, audio.mvex), "trex");
  if (!videoTrex || !audioTrex) {
    throw new Error("track extends box not found");
  }
  const audioTrexCopy = sliceBox(audio.data, audioTrex);
  writeU32(audioTrexCopy, audioTrex.dataStart - audioTrex.start + 4, audioTrackId);

  const children: Uint8Array[] = [];
  if (mehd) {
    children.push(sliceBox(video.data, mehd));
  }
  children.push(sliceBox(video.data, videoTrex), audioTrexCopy);
  return buildBox("mvex", concat(children));
}

function retrackTrak(trak: Uint8Array, trackId: number): Uint8Array {
  const tkhd = findBox(parseBoxes(trak, 8, trak.length), "tkhd");
  if (!tkhd) {
    throw new Error("track header not found");
  }
  writeU32(trak, tkhd.dataStart + (boxVersion(trak, tkhd) === 1 ? 20 : 12), trackId);
  return trak;
}

function patchMoofInPlace(moof: Uint8Array, trackId: number | null, sequence: number): void {
  const moofChildren = parseBoxes(moof, 8, moof.length);
  const mfhd = findBox(moofChildren, "mfhd");
  if (!mfhd) {
    throw new Error("movie fragment header not found");
  }
  writeU32(moof, mfhd.dataStart + 4, sequence);
  if (trackId !== null) {
    const traf = findBox(moofChildren, "traf");
    const tfhd = traf ? findBox(parseBoxes(moof, traf.dataStart, traf.end), "tfhd") : undefined;
    if (!tfhd) {
      throw new Error("track fragment header not found");
    }
    writeU32(moof, tfhd.dataStart + 4, trackId);
  }
}

function rewriteMoof(data: Uint8Array, moofBox: Box, trackId: number | null, sequence: number): Uint8Array {
  const moof = sliceBox(data, moofBox);
  patchMoofInPlace(moof, trackId, sequence);
  return moof;
}
