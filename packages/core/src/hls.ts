import { concat } from "./isobmff";
import { readBody, type Net, type SegmentedStream } from "./internal";
import { packedAacToMp4 } from "./packed-aac";

// HLS support for the fMP4/CMAF playlists reddit-style muxing already covers:
// a media playlist is an EXT-X-MAP init plus media segments (often byte ranges of
// one CMAF file). Packed AAC audio is also packaged into fMP4 for merging with
// YouTube's HLS video. No MPEG-TS demuxing is involved.

// Init segments (EXT-X-MAP) carry no duration; media segments carry their EXTINF.
type Segment = { url: string; range: { length: number; offset: number } | null; duration: number | null };

export type HlsVariant = { width: number; height: number; bandwidth: number; url: string; audioGroup: string | null; codecs?: string };
export type HlsMaster = { variants: HlsVariant[]; audio: Record<string, string> };

export function isMasterPlaylist(text: string): boolean {
  return text.includes("#EXT-X-STREAM-INF");
}

export function parseMaster(text: string, baseUrl: string, options: { preferOriginalAudio?: boolean } = {}): HlsMaster {
  const lines = text.split("\n").map((line) => line.trim());
  const audio: Record<string, string> = {};
  const audioPreference: Record<string, number> = {};
  const variants: HlsVariant[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=AUDIO/.test(line)) {
      const group = line.match(/GROUP-ID="([^"]+)"/)?.[1];
      const uri = line.match(/URI="([^"]+)"/)?.[1];
      const isDefault = /(?:^|,)DEFAULT=YES(?:,|$)/.test(line);
      const name = line.match(/(?:^|,)NAME="([^"]+)"/)?.[1] ?? "";
      const isOriginal = options.preferOriginalAudio && /\boriginal\b/i.test(name);
      const preference = isOriginal ? 2 : isDefault ? 1 : 0;
      if (group && uri && (!audio[group] || preference > audioPreference[group])) {
        audio[group] = new URL(uri, baseUrl).href;
        audioPreference[group] = preference;
      }
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const target = lines[index + 1];
      if (target && !target.startsWith("#")) {
        const resolution = line.match(/RESOLUTION=(\d+)x(\d+)/);
        const codecs = line.match(/CODECS="([^"]+)"/)?.[1];
        variants.push({
          width: resolution ? Number(resolution[1]) : 0,
          height: resolution ? Number(resolution[2]) : 0,
          bandwidth: Number(line.match(/BANDWIDTH=(\d+)/)?.[1] ?? 0),
          url: new URL(target, baseUrl).href,
          audioGroup: line.match(/AUDIO="([^"]+)"/)?.[1] ?? null,
          ...(codecs ? { codecs } : {}),
        });
      }
    }
  }
  return { variants, audio };
}

export async function assembleHls(net: Net, playlistUrl: string, headers: HeadersInit): Promise<Uint8Array> {
  const stream = await hlsStream(net, playlistUrl, headers);
  return stream.fetch({ first: 0, last: stream.spans.length - 1 });
}

export async function hlsStream(net: Net, playlistUrl: string, headers: HeadersInit): Promise<SegmentedStream> {
  const text = await readBody(net, playlistUrl, { headers }, async (response) => {
    if (!response.ok) {
      throw new Error(`HLS playlist failed: ${response.status}`);
    }
    return response.text();
  });
  const segments = mediaSegments(text, playlistUrl);
  let time = 0;
  const spans = segments.flatMap((segment) => {
    if (segment.duration === null) {
      return [];
    }
    const span = { segment, start: time, end: time + segment.duration };
    time = span.end;
    return [span];
  });
  if (spans.length === 0) {
    throw new Error("HLS playlist has no segments");
  }
  return {
    spans,
    fetch: async ({ first, last }) => {
      const media = new Set(spans.slice(first, last + 1).map((span) => span.segment));
      const bytes = await fetchSegments(net, segments.filter((segment) => segment.duration === null || media.has(segment)), headers);
      return packedAacToMp4(bytes) ?? concat(bytes);
    },
  };
}

function mediaSegments(text: string, baseUrl: string): Segment[] {
  const segments: Segment[] = [];
  let pendingRange: { length: number; offset: number } | null = null;
  let pendingDuration = 0;
  let nextOffset = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#EXT-X-MAP:")) {
      const uri = line.match(/URI="([^"]+)"/)?.[1];
      if (uri) {
        const range = byteRange(line.match(/BYTERANGE="([^"]+)"/)?.[1], nextOffset);
        segments.push({ url: new URL(uri, baseUrl).href, range, duration: null });
        nextOffset = range ? range.offset + range.length : nextOffset;
      }
    } else if (line.startsWith("#EXTINF:")) {
      pendingDuration = Number.parseFloat(line.slice("#EXTINF:".length)) || 0;
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingRange = byteRange(line.slice("#EXT-X-BYTERANGE:".length), nextOffset);
      nextOffset = pendingRange ? pendingRange.offset + pendingRange.length : nextOffset;
    } else if (line.length > 0 && !line.startsWith("#")) {
      segments.push({ url: new URL(line, baseUrl).href, range: pendingRange, duration: pendingDuration });
      pendingRange = null;
      pendingDuration = 0;
    }
  }
  return segments;
}

// EXT-X-BYTERANGE is `length[@offset]`; a missing offset continues from the end of
// the previous sub-range of the same resource.
function byteRange(spec: string | undefined, runningOffset: number): { length: number; offset: number } | null {
  const match = spec?.trim().match(/^(\d+)(?:@(\d+))?$/);
  if (!match) {
    return null;
  }
  return { length: Number(match[1]), offset: match[2] === undefined ? runningOffset : Number(match[2]) };
}

// Segments are fetched with a small concurrency window on short playlists, and
// sequentially on long playlists so CDNs like YouTube GVS do not trip burst 401s.
async function fetchSegments(net: Net, segments: Segment[], headers: HeadersInit): Promise<Uint8Array[]> {
  const results = new Array<Uint8Array>(segments.length);
  const concurrency = segments.length > 64 ? 1 : Math.min(4, segments.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < segments.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fetchSegment(net, segments[index], headers);
    }
  }
  const workers = Array.from({ length: concurrency }, worker);
  await Promise.all(workers);
  return results;
}

async function fetchSegment(net: Net, segment: Segment, headers: HeadersInit): Promise<Uint8Array> {
  const requestHeaders = new Headers(headers);
  if (segment.range) {
    requestHeaders.set("range", `bytes=${segment.range.offset}-${segment.range.offset + segment.range.length - 1}`);
  }
  return readBody(net, segment.url, { headers: requestHeaders }, async (response) => {
    if (!response.ok) {
      throw new Error(`HLS segment failed: ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  });
}
