import { asUrl, createNet, hostMatches, PostfetchError, validClip, type MediaClip, type Platform, type PostfetchResult, type ResolveContext } from "./internal";
import { resolveBluesky } from "./bluesky";
import { resolveCoub } from "./coub";
import { resolveFacebook } from "./facebook";
import { resolveImgur } from "./imgur";
import { resolveInstagram } from "./instagram";
import { resolveLinkedin } from "./linkedin";
import { resolvePinterest } from "./pinterest";
import { resolveReddit } from "./reddit";
import { resolveRedgifs } from "./redgifs";
import { resolveSoundcloud } from "./soundcloud";
import { resolveSpotify } from "./spotify";
import { resolveStreamable } from "./streamable";
import { resolveThreads } from "./threads";
import { resolveTiktok } from "./tiktok";
import { resolveTwitch } from "./twitch";
import { resolveTwitter } from "./twitter";
import { resolveVimeo } from "./vimeo";
import { resolveYoutube } from "./youtube";

/** Options for {@link postfetch}. */
export type PostfetchOptions = {
  /** Custom `fetch` implementation — inject one to unit-test resolvers offline. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Maximum comments/replies after the linked post on platforms that expose them (X, Reddit, Bluesky, YouTube, SoundCloud, Instagram, TikTok, LinkedIn). Where threaded replies exist, prefers the author's chain and falls back to top direct comments. */
  comments?: number;
  /** Allowed X text languages, in preference order. Preserve allowed originals;
   * otherwise translate to the first language, then English, then keep the original.
   * Omit to keep original text. Applies to quotes, parents and requested replies too.
   */
  languages?: string[];
  /** Preferred media width in pixels; the closest available rendition is chosen. Defaults to `720`. */
  preferredWidth?: number;
  /**
   * Soft file-size cap in bytes. Resolvers probe candidate renditions with HEAD
   * (or use exact manifest byte lengths) and pick the highest-quality result
   * under the cap without re-fetching the post page. When no rendition fits,
   * X returns its smallest variants and other platforms return a smaller
   * rendition when available, or the normal result unchanged.
   */
  tryMaxBytes?: number;
  /**
   * Time window in seconds to download from a YouTube video. It is clamped to
   * the video and returned as {@link MediaItem.clip}; download helpers then fetch
   * only the fragments covering it, and `tryMaxBytes` sizes the window rather
   * than the whole video.
   */
  clip?: MediaClip;
  /** Optional signal to cancel in-flight resolution requests. */
  signal?: AbortSignal;
};

/**
 * Resolve a public social post URL to its media.
 *
 * Detects the platform from the URL host, then returns the post's media as typed
 * {@link MediaItem}s — direct CDN URLs plus the headers needed to fetch them. It
 * performs no side effects beyond the lookup; use {@link download},
 * {@link downloadBlob}, {@link archive} or {@link toResponse} to turn the result
 * into bytes, a `Blob` or a `Response`.
 *
 * @param url A post URL from a supported platform.
 * @param options See {@link PostfetchOptions}.
 * @returns The resolved post and its media items.
 * @throws {PostfetchError} If the URL is empty or its host is unsupported.
 *
 * @example
 * ```ts
 * import { postfetch } from "@postfetch/core";
 *
 * const result = await postfetch("https://vt.tiktok.com/ZSxpHvCUM/");
 * for (const item of result.items) console.log(item.kind, item.url);
 * ```
 */
export async function postfetch(url: string, options: PostfetchOptions = {}): Promise<PostfetchResult> {
  const trimmed = url.trim();
  if (trimmed.length === 0) {
    throw new PostfetchError(400, "url is required");
  }
  if (options.tryMaxBytes !== undefined && (!Number.isSafeInteger(options.tryMaxBytes) || options.tryMaxBytes <= 0)) {
    throw new PostfetchError(400, "tryMaxBytes must be a positive integer");
  }
  if (options.clip !== undefined && !validClip(options.clip)) {
    throw new PostfetchError(400, "clip must have a non-negative finite start and a positive finite duration");
  }
  const baseFetch = options.fetch ?? globalThis.fetch;
  const context: ResolveContext = {
    fetch: baseFetch,
    net: createNet(baseFetch, options.signal),
    languages: options.languages === undefined ? undefined : normalizeLanguages(options.languages),
    comments: options.comments,
    preferredWidth: options.preferredWidth ?? 720,
    tryMaxBytes: options.tryMaxBytes,
    clip: options.clip,
    signal: options.signal,
    url: trimmed,
  };
  return resolve(context);
}

function normalizeLanguages(languages: string[]): string[] {
  if (!Array.isArray(languages) || languages.length === 0 || languages.some((lang) => typeof lang !== "string" || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(lang))) {
    throw new PostfetchError(400, "languages must be a non-empty list of language codes");
  }
  return [...new Set(languages.map((lang) => lang.toLowerCase()))];
}

async function resolve(context: ResolveContext): Promise<PostfetchResult> {
  switch (detect(context.url)) {
    case "bluesky":
      return resolveBluesky(context);
    case "coub":
      return resolveCoub(context);
    case "facebook":
      return resolveFacebook(context);
    case "imgur":
      return resolveImgur(context);
    case "instagram":
      return resolveInstagram(context);
    case "linkedin":
      return resolveLinkedin(context);
    case "pinterest":
      return resolvePinterest(context);
    case "reddit":
      return resolveReddit(context);
    case "redgifs":
      return resolveRedgifs(context);
    case "soundcloud":
      return resolveSoundcloud(context);
    case "spotify":
      return resolveSpotify(context);
    case "streamable":
      return resolveStreamable(context);
    case "threads":
      return resolveThreads(context);
    case "tiktok":
      return resolveTiktok(context);
    case "twitch":
      return resolveTwitch(context);
    case "twitter":
      return resolveTwitter(context);
    case "vimeo":
      return resolveVimeo(context);
    case "youtube":
      return resolveYoutube(context);
  }
}

const PINTEREST_HOST = /^(?:[a-z0-9-]+\.)*pinterest\.[a-z]{2,}(?:\.[a-z]{2,})?$/;

/**
 * Detect which platform a URL belongs to, from its host.
 *
 * @param url Any URL.
 * @returns The matched {@link Platform}.
 * @throws {PostfetchError} If the host is not a supported platform.
 */
export function detect(url: string): Platform {
  const parsed = asUrl(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PostfetchError(400, "only http and https URLs are supported");
  }
  const host = parsed.hostname.toLowerCase();
  if (hostMatches(host, "tiktok.com")) {
    return "tiktok";
  }
  if (hostMatches(host, "instagram.com")) {
    return "instagram";
  }
  if (hostMatches(host, "linkedin.com") || host === "lnkd.in") {
    return "linkedin";
  }
  if (PINTEREST_HOST.test(host) || host === "pin.it") {
    return "pinterest";
  }
  if (hostMatches(host, "reddit.com") || host === "redd.it") {
    return "reddit";
  }
  if (hostMatches(host, "soundcloud.com") || host === "snd.sc") {
    return "soundcloud";
  }
  if (host === "open.spotify.com") {
    return "spotify";
  }
  if (hostMatches(host, "youtube.com") || host === "youtu.be") {
    return "youtube";
  }
  if (hostMatches(host, "facebook.com") || host === "fb.watch") {
    return "facebook";
  }
  if (hostMatches(host, "threads.com") || hostMatches(host, "threads.net")) {
    return "threads";
  }
  if (hostMatches(host, "x.com") || hostMatches(host, "twitter.com")) {
    return "twitter";
  }
  if (hostMatches(host, "bsky.app")) {
    return "bluesky";
  }
  if (hostMatches(host, "twitch.tv")) {
    return "twitch";
  }
  if (hostMatches(host, "coub.com")) {
    return "coub";
  }
  if (hostMatches(host, "vimeo.com")) {
    return "vimeo";
  }
  if (hostMatches(host, "streamable.com")) {
    return "streamable";
  }
  if (hostMatches(host, "redgifs.com")) {
    return "redgifs";
  }
  if (hostMatches(host, "imgur.com")) {
    return "imgur";
  }
  throw new PostfetchError(400, "unsupported platform URL");
}
