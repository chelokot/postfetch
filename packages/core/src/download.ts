import { dashStream } from "./dash";
import { assembleHls, hlsStream } from "./hls";
import { clipRange, createNet, PostfetchError, readBody, type MediaClip, type MediaItem, type Net, type PostfetchResult, type SegmentedStream } from "./internal";
import { concat } from "./isobmff";
import { prepareMp4 } from "./mp4-remux";
import { mergeAudioVideo, mergeAudioVideoStream } from "./remux";
import { trimFragments } from "./trim";
import { zip, zipStream } from "./zip";

// YouTube GVS throttles open-ended GETs and >10 MiB range requests to playback
// bitrate; fetching 8 MiB query ranges keeps adaptive downloads at full line rate.
const YOUTUBE_RANGE_CHUNK_BYTES = 8 * 1024 * 1024;
const DIRECT_INITIAL_RANGE_BYTES = 2 * 1024 * 1024;
const DIRECT_LARGE_CHUNK_BYTES = 4 * 1024 * 1024;
const LARGE_FILE_THRESHOLD_BYTES = 32 * 1024 * 1024;
const DEFAULT_RANGE_CONCURRENCY = 4;
const DEFAULT_ARCHIVE_CONCURRENCY = 6;

// A muxed item carries a separate audio stream; an HLS item carries playlists.
function buffered(item: MediaItem): boolean {
  return Boolean(item.audio) || item.hls === true;
}

// Non-HLS, non-clip muxed fMP4 items (YouTube adaptive, Reddit DASH) can be
// merged incrementally in a streaming pipeline instead of buffering the full file.
function streamableMuxed(item: MediaItem): boolean {
  return Boolean(item.audio) && item.hls !== true && !item.clip;
}

/** Options for {@link download}, {@link archive} and {@link toResponse}. */
export type DownloadOptions = {
  /** Custom `fetch` implementation. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Optional signal to abort in-flight downloads. */
  signal?: AbortSignal;
  /**
   * Maximum concurrent chunk/segment/item requests. Defaults to `4` for parallel
   * byte-range downloads and streaming ZIP prefetch, and `6` for `archive()` and
   * short HLS playlists.
   */
  concurrency?: number;
};

/** Options for {@link downloadBlob}. */
export type DownloadBlobOptions = DownloadOptions & {
  /** Command used for opt-in MP4 remuxing. Defaults to `ffmpeg` from `PATH`. */
  ffmpegPath?: string;
  /** Command used to inspect remuxed MP4s. Defaults to `ffprobe` from `PATH`. */
  ffprobePath?: string;
  /** Headers required by the resolved media URL. */
  headers?: HeadersInit;
  /** Normalize an MP4 container with FFmpeg. Defaults to `false`. */
  remux?: boolean;
};

/** A normalized video and upload metadata produced by `remux: true`. */
export type RemuxedVideo = {
  blob: Blob;
  duration: number;
  height: number;
  thumbnail: Blob;
  width: number;
};

/** A zip archive produced by {@link archive}. */
export type Archive = {
  /** The zip bytes (store mode, built in-process). */
  bytes: Uint8Array;
  /** Suggested download filename. */
  filename: string;
  /** Always `"application/zip"`. */
  mime: "application/zip";
};

type RuntimeOptions = {
  baseFetch: typeof fetch;
  concurrency?: number;
  net: Net;
  rangeConcurrency: number;
  archiveConcurrency: number;
  signal?: AbortSignal;
};

function runtimeOptions(options: DownloadOptions): RuntimeOptions {
  if (options.concurrency !== undefined && (!Number.isSafeInteger(options.concurrency) || options.concurrency <= 0)) {
    throw new PostfetchError(400, "concurrency must be a positive integer");
  }
  const baseFetch = options.fetch ?? globalThis.fetch;
  return {
    archiveConcurrency: options.concurrency ?? DEFAULT_ARCHIVE_CONCURRENCY,
    baseFetch,
    concurrency: options.concurrency,
    net: createNet(baseFetch, options.signal),
    rangeConcurrency: options.concurrency ?? DEFAULT_RANGE_CONCURRENCY,
    signal: options.signal,
  };
}

/**
 * Fetch a single media item, ready to stream or buffer. Plain items stream from
 * their CDN (using parallel byte-range prefetching automatically on large
 * Range-capable files); muxed fMP4 items (YouTube/Reddit) stream-merge video
 * and audio on the fly; HLS and clipped items are assembled in-process.
 *
 * @param item A {@link MediaItem} from a {@link PostfetchResult}.
 * @param options See {@link DownloadOptions}.
 * @returns A streaming or buffered `Response` of the media file.
 * @throws {PostfetchError} If the CDN responds with a non-OK status.
 *
 * @example
 * ```ts
 * const result = await postfetch(url);
 * await Bun.write(result.items[0].filename, await download(result.items[0]));
 * ```
 */
export async function download(item: MediaItem, options: DownloadOptions = {}): Promise<Response> {
  const ctx = runtimeOptions(options);
  if (streamableMuxed(item)) {
    const stream = await openMuxedStream(ctx, item, item.audio!);
    return new Response(stream, { headers: { "content-type": item.mime } });
  }
  if (buffered(item)) {
    const bytes = await itemBytes(ctx, item);
    return new Response(toArrayBuffer(bytes), { headers: { "content-length": String(bytes.length), "content-type": item.mime } });
  }
  const opened = await openMediaStream(ctx, item.url, item.headers);
  if (opened.response) {
    return opened.response;
  }
  const headers = new Headers({ "content-type": opened.contentType ?? item.mime });
  if (opened.contentLength !== null) {
    headers.set("content-length", String(opened.contentLength));
  }
  return new Response(opened.body, { headers });
}

/**
 * Download a resolved media item or direct media URL as a Blob.
 *
 * This is useful for consumers that need to upload media themselves instead of
 * passing its URL to a third party. Pass the full {@link MediaItem} to include
 * separate audio, HLS playlists and required headers. A direct URL only fetches
 * that URL; pass its required CDN headers in the options object. Set `remux: true` to
 * normalize an MP4 with an FFmpeg stream copy; if FFmpeg is unavailable or the
 * remux or metadata extraction fails, the operation throws.
 *
 * @param input A resolved media item (recommended) or direct media URL.
 * @param options Headers, fetch implementation and opt-in remux behavior.
 * @returns A Blob, or with `remux: true`, the normalized video and its metadata.
 *
 * @example Upload a video with FormData
 * ```ts
 * const [media] = (await postfetch(sourceUrl)).items;
 * const video = await downloadBlob(media, { remux: true });
 * form.append("video", video.blob, media.filename);
 * form.append("thumbnail", video.thumbnail, "thumbnail.jpg");
 * ```
 */
export async function downloadBlob(
  input: string | MediaItem,
  options: DownloadBlobOptions & { remux: true },
): Promise<RemuxedVideo>;
/** Download without remuxing and return the upstream media Blob. */
export async function downloadBlob(
  input: string | MediaItem,
  options?: DownloadBlobOptions & { remux?: false },
): Promise<Blob>;
/** @deprecated Pass headers and fetch in a single {@link DownloadBlobOptions} object. */
export async function downloadBlob(url: string, headers?: HeadersInit, options?: DownloadOptions): Promise<Blob>;
export async function downloadBlob(
  input: string | MediaItem,
  optionsOrHeaders: DownloadBlobOptions | HeadersInit = {},
  legacyOptions: DownloadOptions = {},
): Promise<Blob | RemuxedVideo> {
  const modern = isDownloadBlobOptions(optionsOrHeaders);
  const options = modern ? optionsOrHeaders : legacyOptions;
  const headers = modern ? optionsOrHeaders.headers ?? {} : optionsOrHeaders;
  const ctx = runtimeOptions(options);
  const item = typeof input === "string" ? null
    : { ...input, headers: modern ? optionsOrHeaders.headers ?? input.headers : input.headers };
  const remux = modern && optionsOrHeaders.remux === true;

  let bytes: Uint8Array;
  let contentType: string;
  if (item && buffered(item)) {
    bytes = await itemBytes(ctx, item);
    contentType = item.mime;
  } else {
    const targetUrl = typeof input === "string" ? input : input.url;
    const fetched = await fetchBytesWithType(ctx, targetUrl, item?.headers ?? headers);
    bytes = fetched.bytes;
    contentType = fetched.contentType ?? item?.mime ?? "";
  }

  if (!remux) {
    return new Blob([toArrayBuffer(bytes)], { type: contentType });
  }
  const prepared = await prepareMp4(
    bytes,
    optionsOrHeaders.ffmpegPath,
    optionsOrHeaders.ffprobePath,
    undefined,
    ctx.signal,
  );
  if (!prepared) {
    throw new PostfetchError(500, "MP4 remux or metadata extraction failed");
  }
  return {
    blob: new Blob([toArrayBuffer(prepared.bytes)], { type: contentType || "video/mp4" }),
    duration: prepared.duration,
    height: prepared.height,
    thumbnail: new Blob([toArrayBuffer(prepared.thumbnail)], { type: "image/jpeg" }),
    width: prepared.width,
  };
}

function isDownloadBlobOptions(value: DownloadBlobOptions | HeadersInit): value is DownloadBlobOptions {
  if (value instanceof Headers || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    ("headers" in candidate && typeof candidate.headers !== "string") ||
    typeof candidate.remux === "boolean" ||
    typeof candidate.ffmpegPath === "string" ||
    typeof candidate.ffprobePath === "string" ||
    typeof candidate.fetch === "function" ||
    typeof candidate.concurrency === "number" ||
    candidate.signal instanceof AbortSignal
  );
}

/**
 * Download every item of a result and zip them in-process (store mode).
 *
 * @param result A {@link PostfetchResult}.
 * @param options See {@link DownloadOptions}.
 * @returns The zip bytes and a suggested filename.
 */
export async function archive(result: PostfetchResult, options: DownloadOptions = {}): Promise<Archive> {
  const ctx = runtimeOptions(options);
  const files = await mapConcurrent(
    result.items,
    ctx.archiveConcurrency,
    async (item) => ({ data: await itemBytes(ctx, item), name: item.filename }),
  );
  return { bytes: zip(files), filename: result.archiveFilename, mime: "application/zip" };
}

/**
 * Turn a result into a ready-to-serve `Response`: a single item is streamed as
 * its file (including streaming fMP4 audio/video merge), multiple items stream
 * as a store-mode zip with concurrent entry prefetching. Sets
 * `content-disposition` and the `x-media-*` headers.
 *
 * @param result A {@link PostfetchResult}.
 * @param options See {@link DownloadOptions}.
 * @returns A `Response` a server or edge function can return directly.
 */
export async function toResponse(result: PostfetchResult, options: DownloadOptions = {}): Promise<Response> {
  const response = result.items.length === 1
    ? await singleResponse(result.items[0], options)
    : await archiveResponse(result, options);
  if (result.platform === "spotify") {
    response.headers.set("x-media-platform", result.platform);
    response.headers.set("x-media-id", result.id);
    const youtubeUrl = result.metadata?.extra?.youtubeUrl;
    if (youtubeUrl) response.headers.set("x-media-youtube-url", youtubeUrl);
  }
  return response;
}

async function singleResponse(item: MediaItem, options: DownloadOptions): Promise<Response> {
  const media = await download(item, options);
  const headers = new Headers({
    "content-disposition": `attachment; filename="${item.filename}"`,
    "content-type": media.headers.get("content-type") ?? item.mime,
    "x-media-count": "1",
    "x-media-id": item.id,
    "x-media-kind": item.kind,
    "x-media-platform": item.platform,
  });
  const length = media.headers.get("content-length");
  if (length) {
    headers.set("content-length", length);
  }
  return new Response(media.body, { headers });
}

async function archiveResponse(result: PostfetchResult, options: DownloadOptions): Promise<Response> {
  const ctx = runtimeOptions(options);
  const stream = zipStream(
    result.items.map((item) => ({
      name: item.filename,
      open: async () => {
        if (streamableMuxed(item)) {
          return openMuxedStream(ctx, item, item.audio!);
        }
        if (buffered(item)) {
          return itemBytes(ctx, item);
        }
        const opened = await openMediaStream(ctx, item.url, item.headers);
        return opened.body;
      },
    })),
    ctx.rangeConcurrency,
  );
  return new Response(stream, {
    headers: {
      "content-disposition": `attachment; filename="${result.archiveFilename}"`,
      "content-type": "application/zip",
      "x-media-count": String(result.items.length),
      "x-media-id": result.id,
      "x-media-platform": result.platform,
    },
  });
}

async function openMuxedStream(
  ctx: RuntimeOptions,
  item: MediaItem,
  audio: NonNullable<MediaItem["audio"]>,
): Promise<ReadableStream<Uint8Array>> {
  const [video, audioStream] = await Promise.all([
    openMediaStream(ctx, item.url, item.headers),
    openMediaStream(ctx, audio.url, audio.headers),
  ]);
  return mergeAudioVideoStream(video.body, audioStream.body);
}

type OpenedStream = {
  body: ReadableStream<Uint8Array>;
  contentLength: number | null;
  contentType: string | null;
  response?: Response;
};

async function openMediaStream(ctx: RuntimeOptions, url: string, headers: HeadersInit): Promise<OpenedStream> {
  const ytLength = youtubeRangeLength(url);
  if (ytLength !== null) {
    return {
      body: youtubeRangeStream(ctx.net, url, headers, 0, ytLength - 1, ctx.rangeConcurrency),
      contentLength: ytLength,
      contentType: null,
    };
  }
  const requestHeaders = new Headers(headers);
  const hadExplicitRange = requestHeaders.has("range");
  if (!hadExplicitRange) {
    requestHeaders.set("range", `bytes=0-${DIRECT_INITIAL_RANGE_BYTES - 1}`);
  }
  let response = await ctx.net(url, { headers: requestHeaders });
  if (response.status === 416 && !hadExplicitRange) {
    await response.body?.cancel().catch(() => {});
    response = await ctx.net(url, { headers });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(502, `download failed: ${response.status}`);
  }
  const contentType = response.headers.get("content-type");
  const parsedRange = !hadExplicitRange && response.status === 206
    ? parseContentRange(response.headers.get("content-range"))
    : null;
  if (!parsedRange || parsedRange.start !== 0 || parsedRange.end + 1 >= parsedRange.total) {
    const rawLength = response.headers.get("content-length");
    const length = parsedRange ? parsedRange.total : rawLength && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
    return {
      body: response.body,
      contentLength: length,
      contentType,
      response: response.status === 200 ? response : undefined,
    };
  }
  const chunkSize = parsedRange.total > LARGE_FILE_THRESHOLD_BYTES
    ? DIRECT_LARGE_CHUNK_BYTES
    : DIRECT_INITIAL_RANGE_BYTES;
  const remaining: Array<{ end: number; start: number }> = [];
  for (let offset = parsedRange.end + 1; offset < parsedRange.total; offset += chunkSize) {
    remaining.push({ end: Math.min(offset + chunkSize - 1, parsedRange.total - 1), start: offset });
  }
  const body = prefetchRangeStream(
    response.body,
    remaining.map(({ start, end }) => () => fetchDirectRangeChunk(ctx.net, url, headers, start, end)),
    ctx.rangeConcurrency,
  );
  return { body, contentLength: parsedRange.total, contentType };
}

function youtubeRangeStream(
  net: Net,
  url: string,
  headers: HeadersInit,
  from: number,
  to: number,
  concurrency: number,
): ReadableStream<Uint8Array> {
  const separator = url.includes("?") ? "&" : "?";
  const ranges: Array<{ end: number; start: number }> = [];
  for (let offset = from; offset <= to; offset += YOUTUBE_RANGE_CHUNK_BYTES) {
    ranges.push({ end: Math.min(offset + YOUTUBE_RANGE_CHUNK_BYTES - 1, to), start: offset });
  }
  return prefetchRangeStream(
    null,
    ranges.map(({ start, end }) => () => fetchSingleBytes(net, `${url}${separator}range=${start}-${end}`, headers)),
    concurrency,
  );
}

function prefetchRangeStream(
  initialBody: ReadableStream<Uint8Array> | null,
  chunkLoaders: Array<() => Promise<Uint8Array>>,
  concurrency: number,
): ReadableStream<Uint8Array> {
  const windowSize = Math.max(1, concurrency);
  const inFlight = new Map<number, Promise<Uint8Array>>();
  let nextSchedule = 0;
  let nextEmit = 0;
  let initialReader: ReadableStreamDefaultReader<Uint8Array> | null = initialBody ? initialBody.getReader() : null;

  const schedule = () => {
    while (nextSchedule < chunkLoaders.length && inFlight.size < windowSize) {
      const slot = nextSchedule;
      nextSchedule += 1;
      const promise = chunkLoaders[slot]();
      promise.catch(() => {});
      inFlight.set(slot, promise);
    }
  };

  return new ReadableStream<Uint8Array>({
    start() {
      schedule();
    },
    async pull(controller) {
      if (initialReader) {
        const { done, value } = await initialReader.read();
        if (!done) {
          if (value.byteLength > 0) controller.enqueue(value);
          return;
        }
        initialReader = null;
      }
      if (nextEmit >= chunkLoaders.length) {
        controller.close();
        return;
      }
      schedule();
      const slot = nextEmit;
      nextEmit += 1;
      const pending = inFlight.get(slot) ?? chunkLoaders[slot]();
      inFlight.delete(slot);
      const bytes = await pending;
      schedule();
      if (bytes.byteLength > 0) {
        controller.enqueue(bytes);
      }
    },
    async cancel() {
      if (initialReader) {
        await initialReader.cancel().catch(() => {});
        initialReader = null;
      }
      inFlight.clear();
    },
  });
}

async function itemBytes(ctx: RuntimeOptions, item: MediaItem): Promise<Uint8Array> {
  if (item.clip && (item.hls || item.audio)) {
    return clipBytes(ctx, item, item.clip);
  }
  if (item.hls) {
    const hlsOpts = { baseFetch: ctx.baseFetch, concurrency: ctx.concurrency };
    if (item.audio) {
      const [video, audio] = await Promise.all([
        assembleHls(ctx.net, item.url, item.headers, hlsOpts),
        assembleHls(ctx.net, item.audio.url, item.audio.headers, hlsOpts),
      ]);
      return mergeAudioVideo(video, audio);
    }
    return assembleHls(ctx.net, item.url, item.headers, hlsOpts);
  }
  if (item.audio) {
    return mergedBytes(ctx, item, item.audio);
  }
  return (await fetchBytesWithType(ctx, item.url, item.headers)).bytes;
}

// A clip takes the video fragments covering the window, then the audio covering
// exactly those, trimmed to the same span so both tracks start and end together.
async function clipBytes(ctx: RuntimeOptions, item: MediaItem, clip: MediaClip): Promise<Uint8Array> {
  const hlsOpts = { baseFetch: ctx.baseFetch, concurrency: ctx.concurrency };
  const open = (url: string, headers: HeadersInit) =>
    item.hls ? hlsStream(ctx.net, url, headers, hlsOpts) : indexedStream(ctx, url, headers);
  const [video, audio] = await Promise.all([
    open(item.url, item.headers),
    item.audio ? open(item.audio.url, item.audio.headers) : null,
  ]);
  const videoRange = clipRange(video.spans, clip);
  if (!audio) {
    return video.fetch(videoRange);
  }
  const start = video.spans[videoRange.first].start;
  const duration = video.spans[videoRange.last].end - start;
  const audioRange = clipRange(audio.spans, { start, duration });
  const [videoBytes, audioBytes] = await Promise.all([video.fetch(videoRange), audio.fetch(audioRange)]);
  return mergeAudioVideo(videoBytes, trimFragments(audioBytes, start - audio.spans[audioRange.first].start, duration));
}

function indexedStream(ctx: RuntimeOptions, url: string, headers: HeadersInit): Promise<SegmentedStream> {
  const totalBytes = youtubeRangeLength(url);
  if (totalBytes === null) {
    throw new PostfetchError(400, "clips need a fragment-indexed stream");
  }
  return dashStream((from, to) => fetchYoutubeRange(ctx.net, url, headers, from, to, ctx.rangeConcurrency), totalBytes);
}

// A muxed item's two streams are fetched in parallel and merged in a single pass.
async function mergedBytes(ctx: RuntimeOptions, item: MediaItem, audio: NonNullable<MediaItem["audio"]>): Promise<Uint8Array> {
  const [video, audioBytes] = await Promise.all([
    fetchBytesWithType(ctx, item.url, item.headers),
    fetchBytesWithType(ctx, audio.url, audio.headers),
  ]);
  return mergeAudioVideo(video.bytes, audioBytes.bytes);
}

async function fetchBytesWithType(
  ctx: RuntimeOptions,
  url: string,
  headers: HeadersInit,
): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  const ytLength = youtubeRangeLength(url);
  if (ytLength !== null) {
    return {
      bytes: await fetchYoutubeRange(ctx.net, url, headers, 0, ytLength - 1, ctx.rangeConcurrency),
      contentType: null,
    };
  }
  const requestHeaders = new Headers(headers);
  const hadExplicitRange = requestHeaders.has("range");
  if (!hadExplicitRange) {
    requestHeaders.set("range", `bytes=0-${DIRECT_INITIAL_RANGE_BYTES - 1}`);
  }
  const first = await readBody(ctx.net, url, { headers: requestHeaders }, async (response) => {
    if (response.status === 416 && !hadExplicitRange) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok || !response.body) {
      throw new PostfetchError(502, `download failed: ${response.status}`);
    }
    const parsedRange = !hadExplicitRange && response.status === 206
      ? parseContentRange(response.headers.get("content-range"))
      : null;
    return {
      bytes: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get("content-type"),
      range: parsedRange,
    };
  });
  if (first === null) {
    return readBody(ctx.net, url, { headers }, async (response) => {
      if (!response.ok || !response.body) {
        throw new PostfetchError(502, `download failed: ${response.status}`);
      }
      return {
        bytes: new Uint8Array(await response.arrayBuffer()),
        contentType: response.headers.get("content-type"),
      };
    });
  }
  const range = first.range;
  if (!range || range.start !== 0 || range.end + 1 >= range.total || first.bytes.byteLength >= range.total) {
    return { bytes: first.bytes, contentType: first.contentType };
  }
  const chunkSize = range.total > LARGE_FILE_THRESHOLD_BYTES
    ? DIRECT_LARGE_CHUNK_BYTES
    : DIRECT_INITIAL_RANGE_BYTES;
  const remaining: Array<{ end: number; start: number }> = [];
  for (let offset = range.end + 1; offset < range.total; offset += chunkSize) {
    remaining.push({ end: Math.min(offset + chunkSize - 1, range.total - 1), start: offset });
  }
  // Write chunks directly into a single pre-allocated buffer when every chunk
  // matches its requested byte range (zero extra concat allocation).
  const expectedFirst = range.end - range.start + 1;
  if (first.bytes.byteLength === expectedFirst) {
    const out = new Uint8Array(range.total);
    out.set(first.bytes, 0);
    let exact = true;
    const extras = new Array<Uint8Array>(remaining.length);
    await mapConcurrent(remaining, ctx.rangeConcurrency, async ({ start, end }, index) => {
      const chunk = await fetchDirectRangeChunk(ctx.net, url, headers, start, end);
      extras[index] = chunk;
      if (chunk.byteLength === end - start + 1) {
        out.set(chunk, start);
      } else {
        exact = false;
      }
    });
    return { bytes: exact ? out : concat([first.bytes, ...extras]), contentType: first.contentType };
  }
  const rest = await mapConcurrent(
    remaining,
    ctx.rangeConcurrency,
    ({ start, end }) => fetchDirectRangeChunk(ctx.net, url, headers, start, end),
  );
  return { bytes: concat([first.bytes, ...rest]), contentType: first.contentType };
}

async function fetchDirectRangeChunk(
  net: Net,
  url: string,
  headers: HeadersInit,
  start: number,
  end: number,
): Promise<Uint8Array> {
  const chunkHeaders = new Headers(headers);
  chunkHeaders.set("range", `bytes=${start}-${end}`);
  return fetchSingleBytes(net, url, chunkHeaders);
}

function parseContentRange(header: string | null): { end: number; start: number; total: number } | null {
  if (!header) return null;
  const match = header.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total) || end < start || total <= 0) {
    return null;
  }
  return { end, start, total };
}

async function fetchYoutubeRange(
  net: Net,
  url: string,
  headers: HeadersInit,
  from: number,
  to: number,
  concurrency: number,
): Promise<Uint8Array> {
  const separator = url.includes("?") ? "&" : "?";
  const ranges: Array<{ end: number; start: number }> = [];
  for (let offset = from; offset <= to; offset += YOUTUBE_RANGE_CHUNK_BYTES) {
    ranges.push({ end: Math.min(offset + YOUTUBE_RANGE_CHUNK_BYTES - 1, to), start: offset });
  }
  if (ranges.length === 1) {
    return fetchSingleBytes(net, `${url}${separator}range=${ranges[0].start}-${ranges[0].end}`, headers);
  }
  const chunks = await mapConcurrent(
    ranges,
    concurrency,
    ({ start, end }) => fetchSingleBytes(net, `${url}${separator}range=${start}-${end}`, headers),
  );
  return concat(chunks);
}

async function fetchSingleBytes(net: Net, url: string, headers: HeadersInit): Promise<Uint8Array> {
  return readBody(net, url, { headers }, async (response) => {
    if (!response.ok) {
      throw new PostfetchError(502, `download failed: ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  });
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  workerFn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await workerFn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

function youtubeRangeLength(rawUrl: string): number | null {
  try {
    const parsed = new URL(rawUrl);
    if (!/(?:^|\.)googlevideo\.com$/i.test(parsed.hostname) || !parsed.pathname.startsWith("/videoplayback")) {
      return null;
    }
    if (parsed.searchParams.has("range")) {
      return null;
    }
    const rawLength = parsed.searchParams.get("clen");
    if (!rawLength || !/^\d+$/.test(rawLength)) {
      return null;
    }
    const total = Number(rawLength);
    return Number.isSafeInteger(total) && total > 0 ? total : null;
  } catch {
    return null;
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
