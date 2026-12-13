/** A platform that {@link postfetch} can resolve. */
export type Platform = "facebook" | "instagram" | "linkedin" | "pinterest" | "reddit" | "soundcloud" | "spotify" | "threads" | "tiktok" | "twitter" | "youtube";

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
  | PlatformResult<"facebook", never>
  | PlatformResult<"instagram", InstagramExtra>
  | PlatformResult<"linkedin", never>
  | PlatformResult<"pinterest", PinterestExtra>
  | PlatformResult<"reddit", RedditExtra>
  | PlatformResult<"soundcloud", SoundcloudExtra>
  | PlatformResult<"spotify", SpotifyExtra>
  | PlatformResult<"threads", ThreadsExtra>
  | PlatformResult<"tiktok", TiktokExtra>
  | PlatformResult<"twitter", TwitterExtra>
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
  net: Net;
  preferredWidth: number;
  languages?: string[];
  comments?: number;
  /** Requested soft byte cap, for resolvers that can rank exact rendition sizes. */
  tryMaxBytes?: number;
  /** Requested time window, for resolvers whose streams are fragment-addressable. */
  clip?: MediaClip;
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

export function createNet(baseFetch: typeof fetch = globalThis.fetch): Net {
  return async function net(url, init = {}, attempts = 3): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30_000);
      try {
        const response = await baseFetch(url, { ...init, signal: controller.signal });
        if (!retryable(response.status) || attempt === attempts) {
          return response;
        }
        await sleep(retryDelay(response, attempt));
      } catch (error) {
        lastError = error;
        if (attempt === attempts) {
          break;
        }
        await sleep(500 * 2 ** (attempt - 1));
      } finally {
        clearTimeout(timeout);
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
  for (let attempt = 1; ; attempt += 1) {
    const response = await net(url, init);
    // Let callers report HTTP/empty-body failures without restarting request retries.
    if (!response.ok || !response.body) return read(response);
    try {
      return await read(response);
    } catch (error) {
      if (attempt === 3) throw error;
      await response.body?.cancel().catch(() => {});
      await sleep(500 * 2 ** (attempt - 1));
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

function retryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function retryDelay(response: Response, attempt: number): number {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
    const time = Date.parse(retryAfter);
    if (!Number.isNaN(time) && time > Date.now()) {
      return time - Date.now();
    }
  }
  return Math.min(500 * 2 ** (attempt - 1), 10_000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
