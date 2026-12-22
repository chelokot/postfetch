/** A platform that {@link postfetch} can resolve. */
export type Platform =
  | "bluesky"
  | "coub"
  | "facebook"
  | "imgur"
  | "instagram"
  | "linkedin"
  | "pinterest"
  | "reddit"
  | "redgifs"
  | "soundcloud"
  | "spotify"
  | "streamable"
  | "threads"
  | "tiktok"
  | "twitch"
  | "twitter"
  | "vimeo"
  | "youtube";

/** The kind of a {@link MediaItem}. */
export type MediaKind = "audio" | "image" | "video";

/** A single resolved media file: a direct URL plus everything needed to fetch and name it. */
export type MediaItem = {
  /**
   * When present, this is a video whose audio is a separate stream: {@link MediaItem.url}
   * carries the video track and `audio.url` the audio track (DASH/CMAF hands them out
   * apart). {@link download}, {@link archive} and {@link toResponse} merge the two with
   * the bundled remuxer; callers that read `url` directly get the silent video.
   */
  audio?: { headers: HeadersInit; url: string };
  /**
   * The time window in seconds that matters for this item. Omitted duration
   * runs to the end. For a muxed or HLS item, download helpers fetch only the
   * fragments covering the window: the video starts on the keyframe at or before
   * it and ends on the next fragment boundary, and the audio is trimmed to that
   * same span. Other sources are returned whole: a slideshow
   * soundtrack is trimmed by buildAudioSliderVideo before it is measured or looped.
   */
  clip?: MediaClip;
  /** Suggested download filename. */
  filename: string;
  /** Headers required to fetch {@link MediaItem.url} from the CDN. */
  headers: HeadersInit;
  /**
   * When `true`, {@link MediaItem.url} (and `audio.url`, if set) are HLS media
   * playlists rather than direct files: {@link download} assembles their fMP4
   * segments (or packages packed AAC audio) before serving, and merges tracks when both
   * are present. Callers that read `url` directly get the playlist, not the media.
   */
  hls?: boolean;
  /** Platform media id. */
  id: string;
  /** Whether this item is a video, image or audio file. */
  kind: MediaKind;
  /** MIME type of the media. */
  mime: string;
  /** The platform this item came from. */
  platform: Platform;
  /** Website preview image, displayed below the post's content rather than in its attachment gallery. */
  role?: "linkPreview";
  /** Direct CDN URL of the media. */
  url: string;
};

/** A time window in seconds; an omitted duration runs to the end. */
export type MediaClip = { start: number; duration?: number };

/** A stream addressable by time: its spans in order and a fetch for any contiguous run of them. */
export type SegmentedStream = {
  spans: TimeSpan[];
  /** Bytes of a playable file holding the init data and the spans `first..last`. */
  fetch(range: SpanRange): Promise<Uint8Array>;
};

export type TimeSpan = { start: number; end: number };

/** Inclusive indexes into a span list. */
export type SpanRange = { first: number; last: number };

export function validClip(clip: MediaClip): boolean {
  return Number.isFinite(clip.start) && clip.start >= 0 &&
    (clip.duration === undefined || (Number.isFinite(clip.duration) && clip.duration > 0));
}

/**
 * The contiguous spans covering a clip: from the last span starting at or before
 * the window to the first span reaching its end. Never empty for non-empty spans.
 */
export function clipRange(spans: TimeSpan[], clip: MediaClip): SpanRange {
  const end = clip.duration === undefined ? Infinity : clip.start + clip.duration;
  const first = Math.max(0, spans.findLastIndex((span) => span.start <= clip.start));
  const last = spans.findIndex((span, index) => index >= first && span.end >= end);
  return { first, last: last < 0 ? spans.length - 1 : last };
}

/** The author of a post, normalized across platforms. */
export type PostAuthor = {
  /** Account handle (the `@username`), where the platform exposes one. */
  handle?: string;
  /** Display name, where it differs from the handle. */
  name?: string;
  /** Whether the account is verified, where the platform reports it. */
  verified?: boolean;
  /** Profile image URL, where the platform exposes one. */
  avatar?: string;
};

/**
 * Post metadata normalized across platforms. Every field is optional: an absent
 * field means the sources consulted did not expose it (never a fabricated
 * default — a missing count is `undefined`,
 * not `0`). All counts are non-negative. Platform-specific fields live in `extra`.
 */
export type PostMetadata = {
  /** Short headline, where the platform has one distinct from the body (Reddit, YouTube, Pinterest, SoundCloud). */
  title?: string;
  /** Body text: caption, tweet, description or self-text. */
  text?: string;
  /** Who posted it. */
  author?: PostAuthor;
  /** Publication time as an ISO 8601 string. */
  createdAt?: string;
  /** Positive reactions (likes, upvotes, favorites, diggs). */
  likeCount?: number;
  /** Number of comments or replies. */
  commentCount?: number;
  /** Genuine reshares (TikTok shares, retweets, reposts) — not saves. */
  shareCount?: number;
  /** Views or plays. */
  viewCount?: number;
  /** Whether the post is marked not-safe-for-work, where the platform reports it. */
  nsfw?: boolean;
};

/** Reddit-specific metadata. */
export type RedditExtra = {
  /** Subreddit the post belongs to, without the `r/` prefix. */
  subreddit?: string;
  /** Net score (upvotes minus downvotes); can be negative. */
  score?: number;
  /** Fraction of votes that are upvotes, from 0 to 1. */
  upvoteRatio?: number;
  /** Path of the post on reddit.com, starting with `/r/`. */
  permalink?: string;
};

/** TikTok-specific metadata. */
export type TiktokExtra = {
  /** Times the video was added to favorites. */
  saveCount?: number;
  /** Title of the sound used. */
  musicTitle?: string;
  /** Author of the sound used. */
  musicAuthor?: string;
  /** Two-letter region the video was created in. */
  region?: string;
  /** Video duration in seconds. */
  durationSeconds?: number;
};

/** A Community Note attached to an X post. */
export type TwitterCommunityNote = {
  /** Reader-added context text. */
  text: string;
  /** Source URLs referenced by the note, when exposed. */
  urls?: string[];
};

/** A single choice in an X poll. */
export type TwitterPollChoice = {
  /** Option text. */
  label: string;
  /** Votes cast for this option. */
  count: number;
  /** Share of votes from 0 to 100. */
  percentage: number;
};

/** A poll attached to an X post. */
export type TwitterPoll = {
  /** Poll choices in order. */
  choices: TwitterPollChoice[];
  /** Total votes cast across all choices. */
  totalVotes: number;
  /** Whether voting has ended. */
  ended: boolean;
  /** ISO 8601 end timestamp, when exposed. */
  endsAt?: string;
};

/** X (Twitter)-specific metadata. */
export type TwitterExtra = {
  /** Parent status id when this post is a reply, even if the parent metadata is unavailable. */
  replyToId?: string;
  /** BCP 47 language tag detected for the tweet. */
  lang?: string;
  /** Original text retained when a requested translation is used. */
  originalText?: string;
  /** Language of the translated text. `lang` still describes the original. */
  translatedLang?: string;
  /** The post quoted by this post, when X includes it in the resolved payload. */
  quotedTweet?: TwitterQuotedTweet;
  /** The parent this post replies to, when included by X. Media is not collected. */
  parentTweet?: TwitterQuotedTweet;
  /** Reader-added Community Note attached to the post, when exposed. */
  communityNote?: TwitterCommunityNote;
  /** Poll attached to the post, when exposed. */
  poll?: TwitterPoll;
};

/** A quoted X post and its normalized metadata. */
export type TwitterQuotedTweet = {
  /** Status id of the quoted post. */
  id: string;
  /** Metadata belonging to the quoted post rather than the outer post. */
  metadata: PostMetadata & { extra?: TwitterExtra };
};

/** Instagram-specific metadata. */
export type InstagramExtra = {
  /** Product type, e.g. `clips` for a reel or `feed` for a feed post. */
  productType?: string;
  /** Whether the account hid its like and view counts. */
  countsHidden?: boolean;
  /** Tagged location name, when present. */
  location?: string;
};

/** YouTube-specific metadata. */
export type YoutubeExtra = {
  /** Channel id (`UC…`) of the uploader. */
  channelId?: string;
  /** Video duration in seconds. */
  durationSeconds?: number;
  /** Video keywords. */
  keywords?: string[];
};

/** SoundCloud-specific metadata. */
export type SoundcloudExtra = {
  /** Track genre, when set. */
  genre?: string;
  /** Track license, e.g. `all-rights-reserved`. */
  license?: string;
  /** Track duration in seconds. */
  durationSeconds?: number;
};

/** Spotify track metadata, with the YouTube source selected for downloading. */
export type SpotifyExtra = {
  /** Artists credited on Spotify, in order. */
  artists: string[];
  /** Spotify track duration in seconds, when available. */
  durationSeconds?: number;
  /** Public watch URL passed to the existing YouTube resolver. */
  youtubeUrl: string;
  /** A live performance was selected after original-recording searches failed. */
  youtubeLiveFallback?: boolean;
};

/** Pinterest-specific metadata. */
export type PinterestExtra = {
  /** Times the pin was saved (repinned). */
  saveCount?: number;
  /** Dominant color of the pin image, as a hex string. */
  dominantColor?: string;
  /** Outbound link the pin points to, when set. */
  outboundLink?: string;
};

/** Threads-specific metadata. */
export type ThreadsExtra = {
  /** Parent post id when this post is a reply, even if the parent metadata is unavailable. */
  replyToId?: string;
  /** Whether this post is a reply to another Threads post. */
  isReply?: boolean;
  /** Number of quote posts referencing this post, when reported. */
  quoteCount?: number;
  /** The post quoted by this post, when Threads includes it in the resolved payload. */
  quotedPost?: ThreadsQuotedPost;
};

/** A quoted Threads post and its normalized metadata. */
export type ThreadsQuotedPost = {
  /** Shortcode of the quoted post. */
  id: string;
  /** Metadata belonging to the quoted post rather than the outer post. */
  metadata: PostMetadata & { extra?: ThreadsExtra };
};

/** A quoted Bluesky post and its normalized metadata. */
export type BlueskyQuotedPost = {
  /** Record key (rkey) of the quoted post. */
  id: string;
  /** Metadata belonging to the quoted post. */
  metadata: PostMetadata & { extra?: BlueskyExtra };
};

/** Bluesky-specific metadata. */
export type BlueskyExtra = {
  /** Parent post record key when this post is a reply. */
  replyToId?: string;
  /** Number of quote posts referencing this post, when reported. */
  quoteCount?: number;
  /** Quoted Bluesky post embedded inside this post, when present. */
  quotedPost?: BlueskyQuotedPost;
};

/** Twitch Clip-specific metadata. */
export type TwitchExtra = {
  /** Broadcaster channel login name. */
  broadcaster?: string;
  /** Game or category name, when exposed. */
  game?: string;
  /** Clip duration in seconds. */
  durationSeconds?: number;
};

/** Coub-specific metadata. */
export type CoubExtra = {
  /** Loop duration in seconds. */
  durationSeconds?: number;
  /** Channel permalink. */
  channel?: string;
};

/** Vimeo-specific metadata. */
export type VimeoExtra = {
  /** Video duration in seconds. */
  durationSeconds?: number;
};

/** Streamable-specific metadata. */
export type StreamableExtra = {
  /** Video duration in seconds. */
  durationSeconds?: number;
};

/** RedGifs-specific metadata. */
export type RedgifsExtra = {
  /** Video duration in seconds. */
  durationSeconds?: number;
  /** Content tags, when present. */
  tags?: string[];
};

/** Imgur-specific metadata. */
export type ImgurExtra = {
  /** Whether the resolved URL is an album/gallery. */
  isAlbum?: boolean;
};

/** A reply with its own metadata and downloadable media, separate from the main post. */
export type PostComment = {
  /** Reply post id. */
  id: string;
  /** Permalink to the reply. */
  url: string;
  /** Normalized reply metadata. */
  metadata: PostMetadata;
  /** Attachments belonging to this reply. */
  items: MediaItem[];
};

/** The result of resolving a post: its platform, id, media items and metadata. */
export type PostfetchResult =
  | PlatformResult<"bluesky", BlueskyExtra>
  | PlatformResult<"coub", CoubExtra>
  | PlatformResult<"facebook", never>
  | PlatformResult<"imgur", ImgurExtra>
  | PlatformResult<"instagram", InstagramExtra>
  | PlatformResult<"linkedin", never>
  | PlatformResult<"pinterest", PinterestExtra>
  | PlatformResult<"reddit", RedditExtra>
  | PlatformResult<"redgifs", RedgifsExtra>
  | PlatformResult<"soundcloud", SoundcloudExtra>
  | PlatformResult<"spotify", SpotifyExtra>
  | PlatformResult<"streamable", StreamableExtra>
  | PlatformResult<"threads", ThreadsExtra>
  | PlatformResult<"tiktok", TiktokExtra>
  | PlatformResult<"twitch", TwitchExtra>
  | PlatformResult<"twitter", TwitterExtra>
  | PlatformResult<"vimeo", VimeoExtra>
  | PlatformResult<"youtube", YoutubeExtra>;

/** One platform's variant of a {@link PostfetchResult}, carrying that platform's `extra` metadata shape. */
export type PlatformResult<P extends Platform, Extra> = {
  /** Suggested filename when zipping every item. */
  archiveFilename: string;
  /** Requested replies, or an empty array when not requested, unsupported or unavailable. */
  comments: PostComment[];
  /** Platform post/media id. */
  id: string;
  /** The post's media, in order. */
  items: MediaItem[];
  /** The platform the post came from. */
  platform: P;
  /** Normalized post metadata, when any was available. */
  metadata?: PostMetadata & {
    /** Platform-specific metadata not covered by the normalized fields. */
    extra?: Extra;
  };
};

export type Net = (url: string, init?: RequestInit, attempts?: number) => Promise<Response>;

export type ResolveContext = {
  fetch: typeof fetch;
  net: Net;
  preferredWidth: number;
  languages?: string[];
  comments?: number;
  /** Requested soft byte cap, for resolvers that can rank exact rendition sizes. */
  tryMaxBytes?: number;
  /** Requested time window, for resolvers whose streams are fragment-addressable. */
  clip?: MediaClip;
  /** Optional signal to cancel in-flight resolution requests. */
  signal?: AbortSignal;
  url: string;
};

/**
 * Why a post could not be resolved, when the platform makes the cause knowable.
 * Lets callers tell a user-facing limitation (age-gated, private, removed) apart
 * from a transient/technical failure.
 */
export type PostfetchReason =
  | "ageRestricted"
  | "private"
  | "loginRequired"
  | "deleted"
  | "notFound"
  | "noMatch"
  | "rateLimited"
  | "unavailable";

/** An error carrying an HTTP status, so adapters can map failures onto responses. */
export class PostfetchError extends Error {
  /**
   * Create an error tagged with an HTTP status.
   *
   * @param status HTTP status that best describes the failure.
   * @param message Human-readable message.
   * @param reason Machine-readable cause, when the platform makes it knowable.
   */
  constructor(
    /** HTTP status that best describes the failure. */
    readonly status: number,
    message: string,
    /** Machine-readable cause, when the platform makes it knowable. */
    readonly reason?: PostfetchReason,
  ) {
    super(message);
    this.name = "PostfetchError";
  }
}

export type Json = Record<string, unknown>;

const MAX_RETRY_DELAY_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;
const BODY_TIMEOUT_MS = 120_000;

function combineSignals(primary?: AbortSignal | null, secondary?: AbortSignal | null): { signal: AbortSignal; cleanup: () => void } {
  if (!primary) return { signal: secondary!, cleanup: () => {} };
  if (!secondary) return { signal: primary, cleanup: () => {} };
  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([primary, secondary]), cleanup: () => {} };
  }
  const merged = new AbortController();
  const abort = () => merged.abort();
  if (primary.aborted || secondary.aborted) {
    merged.abort();
    return { signal: merged.signal, cleanup: () => {} };
  }
  primary.addEventListener("abort", abort, { once: true });
  secondary.addEventListener("abort", abort, { once: true });
  return {
    signal: merged.signal,
    cleanup: () => {
      primary.removeEventListener("abort", abort);
      secondary.removeEventListener("abort", abort);
    },
  };
}

export function createNet(baseFetch: typeof fetch = globalThis.fetch, defaultSignal?: AbortSignal): Net {
  return async function net(url, init = {}, attempts = 3): Promise<Response> {
    const callerSignal = init.signal ?? defaultSignal;
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error ? callerSignal.reason : new DOMException("Aborted", "AbortError");
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      const { signal, cleanup } = combineSignals(callerSignal, controller.signal);
      try {
        const response = await baseFetch(url, { ...init, signal });
        if (!retryable(response.status) || attempt === attempts) {
          return response;
        }
        const delay = retryDelay(response, attempt);
        await response.body?.cancel().catch(() => {});
        await sleep(delay, callerSignal);
      } catch (error) {
        lastError = error;
        if (attempt === attempts || callerSignal?.aborted) {
          break;
        }
        await sleep(jitter(500 * 2 ** (attempt - 1)), callerSignal);
      } finally {
        clearTimeout(timeout);
        cleanup();
      }
    }
    throw lastError instanceof Error ? lastError : new Error("request failed");
  };
}

/** Retry interrupted body reads; request/status retries remain owned by net. */
export async function readBody<T>(
  net: Net,
  url: string,
  init: RequestInit,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const callerSignal = init.signal;
  for (let attempt = 1; ; attempt += 1) {
    const bodyController = new AbortController();
    const bodyTimeout = setTimeout(() => bodyController.abort(), BODY_TIMEOUT_MS);
    const { signal, cleanup } = combineSignals(callerSignal, bodyController.signal);
    try {
      const response = await net(url, { ...init, signal });
      // Let callers report HTTP/empty-body failures without restarting request retries.
      if (!response.ok || !response.body) return await read(response);
      try {
        return await read(response);
      } catch (error) {
        if (attempt === 3 || callerSignal?.aborted) throw error;
        await response.body?.cancel().catch(() => {});
        await sleep(jitter(500 * 2 ** (attempt - 1)), callerSignal);
      }
    } finally {
      clearTimeout(bodyTimeout);
      cleanup();
    }
  }
}

export function object(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function string(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function count(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

export function isoFromEpochSeconds(value: unknown): string | undefined {
  const seconds = count(value);
  return seconds === undefined ? undefined : new Date(seconds * 1000).toISOString();
}

export function isoFromDateString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

export function asUrl(value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new PostfetchError(400, "invalid url");
  }
}

export function filename(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "_");
}

export function hostMatches(host: string, domain: string): boolean {
  const normalized = host.toLowerCase();
  return normalized === domain || normalized.endsWith(`.${domain}`);
}

export function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

export function decodeHtml(input: string): string {
  return input.replace(/&(#x[\da-f]+|#\d+|amp|apos|gt|lt|nbsp|quot);/gi, (entity, code: string) => {
    if (code[0] !== "#") {
      return HTML_NAMED_ENTITIES[code.toLowerCase()] ?? entity;
    }
    const value = code[1]?.toLowerCase() === "x"
      ? Number.parseInt(code.slice(2), 16)
      : Number.parseInt(code.slice(1), 10);
    return Number.isSafeInteger(value) && value <= 0x10ffff ? String.fromCodePoint(value) : entity;
  });
}

export function reasonStatus(reason: PostfetchReason): number {
  switch (reason) {
    case "ageRestricted":
      return 451;
    case "private":
      return 403;
    case "loginRequired":
      return 401;
    case "rateLimited":
      return 429;
    default:
      return 404;
  }
}

export function cookieHeader(headers: Headers): string | null {
  const getter = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const raw = typeof getter === "function"
    ? getter.call(headers)
    : headers.get("set-cookie")?.split(/,(?=[^;]+?=)/) ?? [];
  const cookies = raw
    .map((part) => part.split(";", 1)[0]?.trim())
    .filter((part): part is string => Boolean(part));
  return cookies.length > 0 ? cookies.join("; ") : null;
}

export function imageFormatFromUrl(rawUrl: string): { extension: string; mime: string } {
  try {
    const pathname = new URL(rawUrl).pathname;
    const matched = pathname.match(/\.(jpe?g|png|webp|gif)$/i)?.[1]?.toLowerCase();
    if (matched === "png") return { extension: "png", mime: "image/png" };
    if (matched === "webp") return { extension: "webp", mime: "image/webp" };
    if (matched === "gif") return { extension: "gif", mime: "image/gif" };
  } catch {
    // Fall back to JPEG when URL cannot be parsed.
  }
  return { extension: "jpg", mime: "image/jpeg" };
}

export function orderedVersions(value: unknown, preferredWidth: number): Array<{ url: string; width: number | null }> {
  const versions = Array.isArray(value) ? value.filter(object) : [];
  const entries: Array<{ url: string; width: number | null; order: number }> = [];
  const seen = new Set<string>();
  for (const candidate of versions) {
    const url = string(candidate.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    entries.push({ url, width: number(candidate.width), order: entries.length });
  }
  if (entries.length <= 1) return entries;
  const best = entries.reduce((current, candidate) => {
    if (candidate.width === null) return current;
    if (current.width === null) return candidate;
    return Math.abs(candidate.width - preferredWidth) < Math.abs(current.width - preferredWidth) ? candidate : current;
  });
  const rest = entries
    .filter((entry) => entry.url !== best.url)
    .sort((left, right) => {
      if (left.width === null && right.width === null) return left.order - right.order;
      if (left.width === null) return 1;
      if (right.width === null) return -1;
      return right.width - left.width || left.order - right.order;
    });
  return [best, ...rest];
}

export function selectVersion(value: unknown, preferredWidth: number): string | null {
  return orderedVersions(value, preferredWidth)[0]?.url ?? null;
}

export async function contentLength(net: Net, url: string, headers: HeadersInit): Promise<number | null> {
  try {
    const response = await net(url, { headers, method: "HEAD" }, 1);
    await response.body?.cancel().catch(() => {});
    const raw = response.ok ? response.headers.get("content-length") : null;
    if (!raw || !/^\d+$/.test(raw)) {
      return null;
    }
    const bytes = Number(raw);
    return Number.isSafeInteger(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

export type SizedCandidate = {
  item: MediaItem;
  quality: number;
};

/**
 * Pick the highest-quality candidate per media group whose combined size fits
 * under `maxBytes` using Pareto-frontier pruning (avoids exponential blowup).
 * Never re-resolves the post page; probes only the already-discovered URLs.
 */
export async function selectSizedGroups(
  net: Net,
  groups: SizedCandidate[][],
  maxBytes: number,
  options: { fallbackSmallestWhenOver?: boolean } = {},
): Promise<MediaItem[]> {
  if (groups.length === 0) return [];
  const fallbackSmallest = options.fallbackSmallestWhenOver === true;
  if (!fallbackSmallest && groups.every((group) => group.length <= 1)) {
    return groups.map((group) => group[0].item);
  }

  const cache = new Map<string, Promise<number | null>>();
  const probeUrl = (url: string, headers: HeadersInit): Promise<number | null> => {
    const existing = cache.get(url);
    if (existing) return existing;
    const pending = contentLength(net, url, headers);
    cache.set(url, pending);
    return pending;
  };
  const probeItem = async (item: MediaItem): Promise<number | null> => {
    if (item.hls) return null;
    const [video, audio] = await Promise.all([
      probeUrl(item.url, item.headers),
      item.audio ? probeUrl(item.audio.url, item.audio.headers) : Promise.resolve(0),
    ]);
    return video === null || audio === null ? null : video + audio;
  };

  const primary = groups.map((group) => group[0]);
  const primarySizes = await Promise.all(primary.map((candidate) => probeItem(candidate.item)));
  const primaryTotal = primarySizes.some((size) => size === null)
    ? null
    : primarySizes.reduce<number>((sum, size) => sum + (size ?? 0), 0);

  if (primaryTotal !== null && primaryTotal <= maxBytes) {
    return primary.map(({ item }) => item);
  }
  if (!fallbackSmallest && primaryTotal === null) {
    return primary.map(({ item }) => item);
  }

  const sized = await Promise.all(
    groups.map((group) =>
      Promise.all(group.map(async (candidate) => ({ ...candidate, bytes: await probeItem(candidate.item) }))),
    ),
  );

  const fitting = paretoBestFitting(sized, maxBytes);
  if (fitting) {
    return fitting.map(({ item }) => item);
  }
  if (fallbackSmallest) {
    return groups.map((group) => group.at(-1)!.item);
  }
  // When nothing fits the cap, return the smallest known combination if it is
  // strictly smaller than the primary rendition; otherwise keep the primary.
  const smallest = sized.map((group) => {
    const known = group.filter((candidate): candidate is typeof candidate & { bytes: number } => candidate.bytes !== null);
    if (known.length === 0) return null;
    return known.reduce((best, candidate) => (candidate.bytes < best.bytes ? candidate : best));
  });
  if (smallest.every((entry) => entry !== null)) {
    const smallestTotal = smallest.reduce((sum, entry) => sum + entry!.bytes, 0);
    if (primaryTotal !== null && smallestTotal < primaryTotal) {
      return smallest.map((entry) => entry!.item);
    }
  }
  return primary.map(({ item }) => item);
}

function paretoBestFitting(
  groups: Array<Array<SizedCandidate & { bytes: number | null }>>,
  maxBytes: number,
): SizedCandidate[] | null {
  let frontier: Array<{ bytes: number; candidates: SizedCandidate[]; quality: number }> = [
    { bytes: 0, candidates: [], quality: 0 },
  ];
  for (const group of groups) {
    const next: typeof frontier = [];
    for (const state of frontier) {
      for (const candidate of group) {
        if (candidate.bytes === null || state.bytes + candidate.bytes > maxBytes) {
          continue;
        }
        next.push({
          bytes: state.bytes + candidate.bytes,
          candidates: [...state.candidates, candidate],
          quality: state.quality + candidate.quality,
        });
      }
    }
    if (next.length === 0) {
      return null;
    }
    next.sort((left, right) => left.bytes - right.bytes || right.quality - left.quality);
    const pruned: typeof frontier = [];
    let bestQuality = -Infinity;
    for (const state of next) {
      if (state.quality > bestQuality) {
        bestQuality = state.quality;
        pruned.push(state);
      }
    }
    frontier = pruned;
  }
  return frontier[frontier.length - 1].candidates;
}

function retryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function retryDelay(response: Response, attempt: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
    }
    const time = Date.parse(retryAfter);
    if (!Number.isNaN(time) && time > Date.now()) {
      return Math.min(time - Date.now(), MAX_RETRY_DELAY_MS);
    }
  }
  return Math.min(jitter(500 * 2 ** (attempt - 1)), MAX_RETRY_DELAY_MS);
}

function jitter(ms: number): number {
  return Math.round(ms * (0.75 + Math.random() * 0.5));
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
