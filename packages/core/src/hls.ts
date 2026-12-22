import { concat } from "./isobmff";
import { PostfetchError, readBody, type Net, type SegmentedStream } from "./internal";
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

const PLAYLIST_CACHE_TTL_MS = 60_000;
const PLAYLIST_CACHE_MAX_ENTRIES = 64;
const playlistCache = new WeakMap<typeof fetch, Map<string, { expiresAt: number; text: string }>>();

export function cachePlaylistText(baseFetch: typeof fetch, url: string, text: string): void {
  let map = playlistCache.get(baseFetch);
  if (!map) {
    map = new Map();
    playlistCache.set(baseFetch, map);
  }
  if (map.size >= PLAYLIST_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(url, { expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS, text });
}

function readCachedPlaylist(baseFetch: typeof fetch | undefined, url: string): string | null {
  if (!baseFetch) return null;
  const map = playlistCache.get(baseFetch);
  const entry = map?.get(url);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    map?.delete(url);
    return null;
  }
  return entry.text;
}

export type HlsFetchOptions = {
  baseFetch?: typeof fetch;
  concurrency?: number;
};

export async function assembleHls(
  net: Net,
  playlistUrl: string,
  headers: HeadersInit,
  options: HlsFetchOptions = {},
): Promise<Uint8Array> {
  const stream = await hlsStream(net, playlistUrl, headers, options);
  return stream.fetch({ first: 0, last: stream.spans.length - 1 });
}

export async function hlsStream(
  net: Net,
  playlistUrl: string,
  headers: HeadersInit,
  options: HlsFetchOptions = {},
): Promise<SegmentedStream> {
  const cached = readCachedPlaylist(options.baseFetch, playlistUrl);
  const text = cached ?? await readBody(net, playlistUrl, { headers }, async (response) => {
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
      const bytes = await fetchSegments(
        net,
        segments.filter((segment) => segment.duration === null || media.has(segment)),
        headers,
        options.concurrency,
      );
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
    if (line.startsWith("#EXT-X-KEY:")) {
      const method = line.match(/METHOD=([^,\s]+)/i)?.[1]?.toUpperCase();
      if (method && method !== "NONE") {
        throw new PostfetchError(403, `HLS stream is encrypted (${method})`, "private");
      }
    } else if (line.startsWith("#EXT-X-MAP:")) {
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

const MAX_COALESCED_RANGE_BYTES = 8 * 1024 * 1024;

type FetchBatch = {
  indices: number[];
  range: { length: number; offset: number } | null;
  slices: Array<{ length: number; offset: number }>;
  url: string;
};

// Coalesce contiguous media byte-range segments on the same URL into fewer HTTP
// Range requests while preserving each segment's slice boundaries for callers
// like packedAacToMp4. Init segments (EXT-X-MAP) remain separate.
function batchSegments(segments: Segment[]): FetchBatch[] {
  const batches: FetchBatch[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const previous = batches.at(-1);
    if (
      segment.duration !== null &&
      segment.range !== null &&
      previous &&
      previous.range !== null &&
      segments[previous.indices[0]].duration !== null &&
      previous.url === segment.url &&
      previous.range.offset + previous.range.length === segment.range.offset &&
      previous.range.length + segment.range.length <= MAX_COALESCED_RANGE_BYTES
    ) {
      previous.slices.push({ length: segment.range.length, offset: previous.range.length });
      previous.range = { length: previous.range.length + segment.range.length, offset: previous.range.offset };
      previous.indices.push(index);
      continue;
    }
    batches.push({
      indices: [index],
      range: segment.range ? { ...segment.range } : null,
      slices: [{ length: segment.range?.length ?? 0, offset: 0 }],
      url: segment.url,
    });
  }
  return batches;
}

class SegmentBurstError extends Error {
  constructor(readonly status: number) {
    super(`HLS segment failed: ${status}`);
  }
}

// Segments are fetched concurrently on short playlists (default 6, or caller-
// configured), serialized by default on long playlists (>64 batches) so CDNs
// like YouTube GVS do not trip burst 401s, and automatically halve concurrency
// (AIMD) if a burst 401/403/429 ever occurs.
async function fetchSegments(
  net: Net,
  segments: Segment[],
  headers: HeadersInit,
  requestedConcurrency?: number,
): Promise<Uint8Array[]> {
  const results = new Array<Uint8Array>(segments.length);
  const batches = batchSegments(segments);
  const initialConcurrency = requestedConcurrency !== undefined
    ? Math.max(1, Math.min(requestedConcurrency, batches.length))
    : batches.length > 64
      ? 1
      : Math.min(6, batches.length);

  let activeLimit = initialConcurrency;
  let active = 0;
  const queue = Array.from({ length: batches.length }, (_, i) => i);
  const retries = new Map<number, number>();
  let firstError: unknown = null;

  await new Promise<void>((resolve, reject) => {
    const pump = () => {
      if (firstError !== null) {
        if (active === 0) reject(firstError);
        return;
      }
      if (queue.length === 0 && active === 0) {
        resolve();
        return;
      }
      while (active < activeLimit && queue.length > 0 && firstError === null) {
        const batchIndex = queue.shift()!;
        const batch = batches[batchIndex];
        active += 1;
        fetchRange(net, batch.url, batch.range, headers).then(
          (bytes) => {
            if (batch.indices.length === 1) {
              results[batch.indices[0]] = bytes;
            } else {
              for (let i = 0; i < batch.indices.length; i += 1) {
                const slice = batch.slices[i];
                results[batch.indices[i]] = bytes.subarray(slice.offset, slice.offset + slice.length);
              }
            }
            active -= 1;
            pump();
          },
          (error) => {
            const count = retries.get(batchIndex) ?? 0;
            if (error instanceof SegmentBurstError && activeLimit > 1 && count < 2) {
              activeLimit = Math.max(1, Math.floor(activeLimit / 2));
              retries.set(batchIndex, count + 1);
              queue.unshift(batchIndex);
              active -= 1;
              setTimeout(pump, 200 * (count + 1));
              return;
            }
            if (firstError === null) firstError = error;
            active -= 1;
            pump();
          },
        );
      }
    };
    pump();
  });

  return results;
}

async function fetchRange(
  net: Net,
  url: string,
  range: { length: number; offset: number } | null,
  headers: HeadersInit,
): Promise<Uint8Array> {
  const requestHeaders = new Headers(headers);
  if (range) {
    requestHeaders.set("range", `bytes=${range.offset}-${range.offset + range.length - 1}`);
  }
  return readBody(net, url, { headers: requestHeaders }, async (response) => {
    if (!response.ok) {
      if (response.status === 401 || response.status === 403 || response.status === 429) {
        throw new SegmentBurstError(response.status);
      }
      throw new Error(`HLS segment failed: ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  });
}
