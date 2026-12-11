import { describe, expect, test } from "bun:test";
import { clipRange, createNet } from "../src/internal";
import { download, type MediaItem } from "../src/index";
import { hlsStream } from "../src/hls";
import { buildBox, childBoxes, concat, findBox, parseBoxes, readU32 } from "../src/isobmff";
import { trimFragments } from "../src/trim";

const TIMESCALE = 1000;
const TRUN_DATA_OFFSET = 0x1;
const TRUN_FIRST_SAMPLE_FLAGS = 0x4;
const TRUN_DURATION = 0x100;
const TRUN_SIZE = 0x200;

type Track = { trackId: number; fragments: number; samplesPerFragment: number; sampleMs: number; trunFlags: number; sidx: boolean };
type Sample = { trackId: number; time: number; duration: number; bytes: Uint8Array };

function u32(...values: number[]): Uint8Array {
  const bytes = new Uint8Array(values.length * 4);
  values.forEach((value, index) => new DataView(bytes.buffer).setUint32(index * 4, value));
  return bytes;
}

function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  return buildBox(type, concat(payload));
}

function u64(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
  return bytes;
}

// Every sample's bytes encode its track and absolute index, so any misaddressed
// trun offset after trimming or merging shows up as the wrong payload.
function sampleBytes(trackId: number, index: number): Uint8Array {
  return Uint8Array.of(trackId, index >> 8, index & 0xff, 0xee);
}

function fragmentedTrack(track: Track): Uint8Array {
  const mvhd = box("mvhd", new Uint8Array(96), u32(track.trackId + 1));
  const tkhd = box("tkhd", u32(0, 0, 0, track.trackId), new Uint8Array(68));
  const mdhd = box("mdhd", u32(0, 0, 0, TIMESCALE, 0, 0));
  const trex = box("trex", u32(0, track.trackId, 1, track.sampleMs, 4, 0));
  const moov = box("moov", mvhd, box("trak", tkhd, box("mdia", mdhd)), box("mvex", trex));
  const fragments: Uint8Array[] = [];
  for (let fragment = 0; fragment < track.fragments; fragment += 1) {
    const first = fragment * track.samplesPerFragment;
    const samples = Array.from({ length: track.samplesPerFragment }, (_, offset) => sampleBytes(track.trackId, first + offset));
    const entries = samples.map(() => concat([
      ...(track.trunFlags & TRUN_DURATION ? [u32(track.sampleMs)] : []),
      ...(track.trunFlags & TRUN_SIZE ? [u32(4)] : []),
    ]));
    const build = (dataOffset: number) => box(
      "moof",
      box("mfhd", u32(0, fragment + 1)),
      box(
        "traf",
        box("tfhd", u32(0x20008, track.trackId, track.sampleMs)),
        box("tfdt", Uint8Array.of(1, 0, 0, 0), u64(first * track.sampleMs)),
        box("trun", u32(track.trunFlags, samples.length, dataOffset), ...(track.trunFlags & TRUN_FIRST_SAMPLE_FLAGS ? [u32(0x2000000)] : []), ...entries),
      ),
    );
    const moof = build(build(0).length + 8);
    fragments.push(moof, box("mdat", ...samples));
  }
  const header = concat([box("ftyp", new TextEncoder().encode("iso6")), moov]);
  if (!track.sidx) {
    return concat([header, ...fragments]);
  }
  const fragmentMs = track.samplesPerFragment * track.sampleMs;
  const references = Array.from({ length: track.fragments }, (_, index) =>
    u32(fragments[index * 2].length + fragments[index * 2 + 1].length, fragmentMs, 0x90000000));
  const sidx = box("sidx", u32(0, 1, TIMESCALE, 0, 0), Uint8Array.of(0, 0, 0, track.fragments), ...references);
  return concat([header, sidx, ...fragments]);
}

function samplesOf(file: Uint8Array): Sample[] {
  const top = parseBoxes(file);
  const samples: Sample[] = [];
  for (const moof of top.filter((candidate) => candidate.type === "moof")) {
    const traf = findBox(childBoxes(file, moof), "traf")!;
    const children = childBoxes(file, traf);
    const tfhd = findBox(children, "tfhd")!;
    const tfdt = findBox(children, "tfdt")!;
    const trun = findBox(children, "trun")!;
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const flags = readU32(file, trun.dataStart) & 0xffffff;
    const fields = [TRUN_DURATION, TRUN_SIZE, 0x400, 0x800].filter((field) => flags & field).length;
    let time = file[tfdt.dataStart] === 1 ? Number(view.getBigUint64(tfdt.dataStart + 4)) : readU32(file, tfdt.dataStart + 4);
    let offset = moof.start + view.getInt32(trun.dataStart + 8);
    let entry = trun.dataStart + 12 + (flags & TRUN_FIRST_SAMPLE_FLAGS ? 4 : 0);
    for (let index = 0; index < readU32(file, trun.dataStart + 4); index += 1, entry += fields * 4) {
      const duration = flags & TRUN_DURATION ? readU32(file, entry) : readU32(file, tfhd.dataStart + 8);
      const size = flags & TRUN_SIZE ? readU32(file, entry + (flags & TRUN_DURATION ? 4 : 0)) : 4;
      samples.push({ trackId: readU32(file, tfhd.dataStart + 4), time, duration, bytes: file.slice(offset, offset + size) });
      time += duration;
      offset += size;
    }
  }
  return samples;
}

function googlevideo(name: string, bytes: Uint8Array) {
  return { url: `https://rr1---sn-test.googlevideo.com/videoplayback?id=${name}&clen=${bytes.length}`, bytes };
}

describe("YouTube clips", () => {
  // Video fragments are 5 s and audio fragments 10 s, as on YouTube, so the
  // audio covering the video's keyframe-aligned window starts earlier.
  const video = googlevideo("video", fragmentedTrack({ trackId: 1, fragments: 6, samplesPerFragment: 5, sampleMs: 1000, trunFlags: TRUN_DATA_OFFSET | TRUN_SIZE, sidx: true }));
  const audio = googlevideo("audio", fragmentedTrack({ trackId: 1, fragments: 3, samplesPerFragment: 20, sampleMs: 500, trunFlags: TRUN_DATA_OFFSET | TRUN_SIZE, sidx: true }));

  function clipItem(clip: MediaItem["clip"]): { item: MediaItem; fetch: typeof globalThis.fetch; ranges: string[] } {
    const ranges: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const source = [video, audio].find((candidate) => url.href.startsWith(candidate.url))!;
      const [from, to] = url.searchParams.get("range")!.split("-").map(Number);
      ranges.push(`${url.searchParams.get("id")}:${from}-${to}`);
      return new Response(source.bytes.slice(from, to + 1));
    }) as typeof globalThis.fetch;
    const item: MediaItem = {
      audio: { headers: {}, url: audio.url }, clip, filename: "clip.mp4", headers: {}, id: "yt",
      kind: "video", mime: "video/mp4", platform: "youtube", url: video.url,
    };
    return { item, fetch, ranges };
  }

  test("fetches only the covering fragments and starts both tracks on the video keyframe", async () => {
    const { item, fetch, ranges } = clipItem({ start: 7, duration: 6 });
    const merged = new Uint8Array(await (await download(item, { fetch })).arrayBuffer());
    const samples = samplesOf(merged);
    const videoSamples = samples.filter((sample) => sample.trackId === 1);
    const audioSamples = samples.filter((sample) => sample.trackId === 2);

    expect(videoSamples.map((sample) => sample.bytes)).toEqual(Array.from({ length: 10 }, (_, index) => sampleBytes(1, 5 + index)));
    expect(audioSamples.map((sample) => sample.bytes)).toEqual(Array.from({ length: 20 }, (_, index) => sampleBytes(1, 10 + index)));
    expect(videoSamples[0].time).toBe(5000);
    expect(audioSamples[0].time).toBe(5000);
    const end = (track: Sample[]) => track[track.length - 1].time + track[track.length - 1].duration;
    expect(end(audioSamples)).toBe(end(videoSamples));
    expect(ranges.filter((range) => !range.endsWith(`:0-${video.bytes.length - 1}`) && !range.endsWith(`:0-${audio.bytes.length - 1}`))).toHaveLength(2);
  });

  test("covers through the last fragment when the window runs past the end", async () => {
    const { item, fetch } = clipItem({ start: 26, duration: 600 });
    const samples = samplesOf(new Uint8Array(await (await download(item, { fetch })).arrayBuffer()));
    expect(samples.filter((sample) => sample.trackId === 1).map((sample) => sample.time)).toEqual([25000, 26000, 27000, 28000, 29000]);
    expect(samples.filter((sample) => sample.trackId === 2).map((sample) => sample.time)[0]).toBe(25000);
  });
});

describe("trimFragments", () => {
  test("keeps per-sample durations and drops the first-sample flags of a trimmed run", () => {
    const track = fragmentedTrack({
      trackId: 7, fragments: 2, samplesPerFragment: 4, sampleMs: 250,
      trunFlags: TRUN_DATA_OFFSET | TRUN_FIRST_SAMPLE_FLAGS | TRUN_DURATION | TRUN_SIZE, sidx: false,
    });
    const samples = samplesOf(trimFragments(track, 0.5, 1));
    expect(samples.map((sample) => [sample.time, sample.bytes])).toEqual([2, 3, 4, 5].map((index) => [index * 250, sampleBytes(7, index)]));
  });

  test("returns untouched fragments verbatim", () => {
    const track = fragmentedTrack({ trackId: 1, fragments: 2, samplesPerFragment: 4, sampleMs: 250, trunFlags: TRUN_DATA_OFFSET | TRUN_SIZE, sidx: false });
    expect(trimFragments(track, 0, 2)).toEqual(track);
  });
});

describe("HLS clips", () => {
  test("fetches the init segment and only the media segments covering the window", async () => {
    const requested: string[] = [];
    const net = createNet((async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url.split("/").pop()!);
      if (url.endsWith(".m3u8")) {
        return new Response(["#EXTM3U", '#EXT-X-MAP:URI="init.mp4"', ...[0, 1, 2, 3, 4].flatMap((index) => ["#EXTINF:4.0,", `${index}.m4s`]), "#EXT-X-ENDLIST"].join("\n"));
      }
      return new Response(new TextEncoder().encode(url.split("/").pop()!));
    }) as typeof globalThis.fetch);
    const stream = await hlsStream(net, "https://cdn.test/video.m3u8", {});
    const bytes = await stream.fetch(clipRange(stream.spans, { start: 5, duration: 6 }));
    expect(new TextDecoder().decode(bytes)).toBe("init.mp41.m4s2.m4s");
    expect(requested).toEqual(["video.m3u8", "init.mp4", "1.m4s", "2.m4s"]);
  });
});
