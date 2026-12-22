import {
  asUrl,
  count,
  filename,
  hostMatches,
  isHttpUrl,
  isoFromDateString,
  number,
  object,
  PostfetchError,
  string,
  type PostComment,
  type PostMetadata,
  type SoundcloudExtra,
  type ResolveContext,
  type Json,
  type Net,
  type PostfetchResult,
  type MediaItem,
} from "./internal";
import { browserUserAgent } from "./fingerprint";

const CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000;
const ASSET_SCAN_CONCURRENCY = 3;
const clientIdCache = new WeakMap<typeof fetch, { expiresAt: number; id: string }>();

export async function resolveSoundcloud(input: ResolveContext): Promise<PostfetchResult> {
  const [url, initialClientId] = await Promise.all([
    canonicalUrl(input.net, input.url),
    appClientId(input.fetch, input.net),
  ]);
  const { clientId, track } = await resolveTrackWithRefresh(input.fetch, input.net, url, initialClientId);
  const id = trackId(track);
  const [item, comments] = await Promise.all([
    audioItem(input.net, track, id, clientId),
    soundcloudComments(input.net, id, string(track.permalink_url) ?? url, clientId, input.comments),
  ]);
  return { archiveFilename: filename(`soundcloud_${id}.zip`), comments, id, items: [item], metadata: soundcloudMetadata(track), platform: "soundcloud" };
}

export function soundcloudMetadata(track: Json): PostMetadata & { extra?: SoundcloudExtra } {
  const user = object(track.user) ? track.user : null;
  const durationMs = count(track.duration);
  return {
    title: string(track.title) ?? undefined,
    text: string(track.description) ?? undefined,
    author: user
      ? { handle: string(user.username) ?? undefined, name: string(user.full_name) ?? undefined }
      : undefined,
    createdAt: isoFromDateString(track.created_at),
    likeCount: count(track.likes_count),
    commentCount: count(track.comment_count),
    shareCount: count(track.reposts_count),
    viewCount: count(track.playback_count),
    extra: {
      genre: string(track.genre) ?? undefined,
      license: string(track.license) ?? undefined,
      durationSeconds: durationMs === undefined ? undefined : Math.round(durationMs / 1000),
    },
  };
}

async function canonicalUrl(net: Net, input: string): Promise<string> {
  const host = asUrl(input).hostname.toLowerCase();
  if (host !== "on.soundcloud.com" && host !== "snd.sc") {
    return input;
  }
  const response = await net(input, { headers: { "user-agent": browserUserAgent() } }, 1);
  await response.body?.cancel().catch(() => {});
  const resolved = asUrl(response.url || input);
  if (!hostMatches(resolved.hostname, "soundcloud.com") && resolved.hostname.toLowerCase() !== "snd.sc") {
    throw new PostfetchError(400, "SoundCloud shortlink redirected off SoundCloud");
  }
  return resolved.href;
}

// SoundCloud's public api-v2 needs a client_id, which the web app ships inside one
// of its asset bundles. Cache it per fetch implementation (with automatic refresh
// on 401/403) so repeated lookups skip the homepage and multi-MB JS scans.
async function appClientId(baseFetch: typeof fetch, net: Net, forceRefresh = false): Promise<string> {
  const cached = !forceRefresh ? clientIdCache.get(baseFetch) : undefined;
  if (cached && cached.expiresAt > Date.now()) {
    return cached.id;
  }
  const home = await net("https://soundcloud.com/", { headers: { "user-agent": browserUserAgent() } });
  if (!home.ok) {
    await home.body?.cancel().catch(() => {});
    throw new Error(`SoundCloud home failed: ${home.status}`);
  }
  const html = await home.text();
  const scripts = [...html.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)]
    .map((match) => match[1])
    .reverse();
  for (let start = 0; start < scripts.length; start += ASSET_SCAN_CONCURRENCY) {
    const batch = scripts.slice(start, start + ASSET_SCAN_CONCURRENCY);
    const ids = await Promise.all(
      batch.map(async (src) => {
        const response = await net(src, { headers: { "user-agent": browserUserAgent() } }, 1).catch(() => null);
        if (!response?.ok) {
          await response?.body?.cancel().catch(() => {});
          return null;
        }
        const code = await response.text().catch(() => "");
        return code.match(/client_id\s*[:=]\s*"([A-Za-z0-9]{20,})"/)?.[1] ?? null;
      }),
    );
    const found = ids.find((id): id is string => id !== null);
    if (found) {
      clientIdCache.set(baseFetch, { expiresAt: Date.now() + CLIENT_ID_TTL_MS, id: found });
      return found;
    }
  }
  throw new Error("SoundCloud client id not found");
}

async function resolveTrackWithRefresh(
  baseFetch: typeof fetch,
  net: Net,
  url: string,
  clientId: string,
): Promise<{ clientId: string; track: Json }> {
  const api = new URL("https://api-v2.soundcloud.com/resolve");
  api.searchParams.set("url", url);
  api.searchParams.set("client_id", clientId);
  let response = await net(api.href, { headers: { accept: "application/json", "user-agent": browserUserAgent() } });
  let activeClientId = clientId;
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    activeClientId = await appClientId(baseFetch, net, true);
    api.searchParams.set("client_id", activeClientId);
    response = await net(api.href, { headers: { accept: "application/json", "user-agent": browserUserAgent() } });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`SoundCloud resolve failed: ${response.status}`);
  }
  const payload = await response.json().catch(() => null);
  if (!object(payload) || string(payload.kind) !== "track") {
    throw new Error("SoundCloud track not found");
  }
  return { clientId: activeClientId, track: payload };
}

async function audioItem(net: Net, track: Json, id: string, clientId: string): Promise<MediaItem> {
  const media = object(track.media) ? track.media : null;
  const transcodings = media && Array.isArray(media.transcodings) ? media.transcodings.filter(object) : [];
  // Prefer the direct progressive mp3; otherwise assemble the AAC HLS playlist
  // (its CMAF segments concatenate into a fragmented mp4) at download time.
  const progressive = transcodings.find((transcoding) => protocol(transcoding) === "progressive");
  const hls = transcodings.find((transcoding) => protocol(transcoding) === "hls" && mimeType(transcoding)?.includes("mp4") === true);
  const chosen = progressive ?? hls;
  if (!chosen) {
    throw new Error("SoundCloud track has no downloadable stream");
  }
  const stream = await streamUrl(net, chosen, clientId);
  const title = string(track.title) ?? id;
  const headers = { "user-agent": browserUserAgent() };
  if (chosen === progressive) {
    return { filename: filename(`soundcloud_${title}.mp3`), headers, id, kind: "audio", mime: "audio/mpeg", platform: "soundcloud", url: stream };
  }
  return { filename: filename(`soundcloud_${title}.m4a`), headers, hls: true, id, kind: "audio", mime: "audio/mp4", platform: "soundcloud", url: stream };
}

async function streamUrl(net: Net, transcoding: Json, clientId: string): Promise<string> {
  const endpoint = string(transcoding.url);
  if (!endpoint) {
    throw new Error("SoundCloud stream endpoint not found");
  }
  const url = new URL(endpoint);
  url.searchParams.set("client_id", clientId);
  const response = await net(url.href, { headers: { accept: "application/json", "user-agent": browserUserAgent() } });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`SoundCloud stream failed: ${response.status}`);
  }
  const payload = await response.json().catch(() => null);
  const stream = object(payload) ? string(payload.url) : null;
  if (!stream) {
    throw new Error("SoundCloud stream url not found");
  }
  return stream;
}

function protocol(transcoding: Json): string | null {
  const format = object(transcoding.format) ? transcoding.format : null;
  return format ? string(format.protocol) : null;
}

function mimeType(transcoding: Json): string | null {
  const format = object(transcoding.format) ? transcoding.format : null;
  return format ? string(format.mime_type) : null;
}

function trackId(track: Json): string {
  const numeric = number(track.id);
  if (numeric !== null) {
    return String(numeric);
  }
  return string(track.permalink) ?? "track";
}

async function soundcloudComments(
  net: Net,
  trackIdValue: string,
  trackUrl: string,
  clientId: string,
  limit: number | undefined,
): Promise<PostComment[]> {
  if (!limit || !Number.isSafeInteger(limit) || limit <= 0 || !/^\d+$/.test(trackIdValue)) return [];
  try {
    const api = new URL(`https://api-v2.soundcloud.com/tracks/${trackIdValue}/comments`);
    api.searchParams.set("threaded", "0");
    api.searchParams.set("filter_replies", "1");
    api.searchParams.set("limit", String(Math.min(limit, 50)));
    api.searchParams.set("client_id", clientId);
    const response = await net(api.href, { headers: { accept: "application/json", "user-agent": browserUserAgent() } }, 1);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return [];
    }
    const payload: unknown = await response.json().catch(() => null);
    const collection = object(payload) && Array.isArray(payload.collection) ? payload.collection.filter(object) : [];
    const comments: PostComment[] = [];
    for (const entry of collection) {
      if (comments.length >= limit) break;
      const body = string(entry.body);
      const commentId = number(entry.id) !== null ? String(entry.id) : string(entry.id);
      if (!body || !commentId) continue;
      const user = object(entry.user) ? entry.user : null;
      const rawAvatar = user ? string(user.avatar_url) : null;
      const avatar = rawAvatar && isHttpUrl(rawAvatar) ? rawAvatar : undefined;
      comments.push({
        id: commentId,
        url: trackUrl,
        items: [],
        metadata: {
          text: body,
          author: user
            ? {
                handle: string(user.username) ?? undefined,
                name: string(user.full_name) ?? undefined,
                ...(avatar ? { avatar } : {}),
              }
            : undefined,
          createdAt: isoFromDateString(entry.created_at),
        },
      });
    }
    return comments;
  } catch {
    return [];
  }
}
