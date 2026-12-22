import { browserUserAgent } from "./fingerprint";
import {
  asUrl,
  bool,
  count,
  filename,
  imageFormatFromUrl,
  isHttpUrl,
  isoFromDateString,
  object,
  PostfetchError,
  string,
  type ImgurExtra,
  type Json,
  type MediaItem,
  type PlatformResult,
  type ResolveContext,
} from "./internal";

const IMGUR_PUBLIC_CLIENT_ID = "546c25a59c58ad7";

export async function resolveImgur(input: ResolveContext): Promise<PlatformResult<"imgur", ImgurExtra>> {
  const parsed = asUrl(input.url);
  const host = parsed.hostname.toLowerCase();
  const headers = { "user-agent": browserUserAgent() };

  // Direct CDN file links (`i.imgur.com/<id>.<ext>`, including `.gifv` -> `.mp4`).
  if (host === "i.imgur.com") {
    const match = parsed.pathname.match(/^\/([A-Za-z0-9]+)\.(mp4|gifv|jpe?g|png|webp|gif)$/i);
    if (!match) {
      throw new PostfetchError(400, "Imgur media URL not recognized");
    }
    const id = match[1];
    const ext = match[2].toLowerCase();
    const isVideo = ext === "mp4" || ext === "gifv";
    const directUrl = ext === "gifv" ? `https://i.imgur.com/${id}.mp4` : parsed.href;
    const { extension, mime } = isVideo ? { extension: "mp4", mime: "video/mp4" } : imageFormatFromUrl(directUrl);
    return {
      archiveFilename: filename(`imgur_${id}.zip`),
      comments: [],
      id,
      items: [{
        filename: filename(`imgur_${id}.${extension}`),
        headers,
        id,
        kind: isVideo ? "video" : "image",
        mime,
        platform: "imgur",
        url: directUrl,
      }],
      platform: "imgur",
    };
  }

  const ref = parseImgurPageUrl(parsed.pathname);
  if (!ref) {
    throw new PostfetchError(400, "Imgur URL not recognized");
  }

  const endpoints = ref.isAlbum
    ? [`https://api.imgur.com/post/v1/albums/${encodeURIComponent(ref.id)}?client_id=${IMGUR_PUBLIC_CLIENT_ID}&include=media,account`]
    : [
        `https://api.imgur.com/post/v1/media/${encodeURIComponent(ref.id)}?client_id=${IMGUR_PUBLIC_CLIENT_ID}&include=media,account`,
        `https://api.imgur.com/post/v1/albums/${encodeURIComponent(ref.id)}?client_id=${IMGUR_PUBLIC_CLIENT_ID}&include=media,account`,
      ];

  let payload: Json | null = null;
  let lastStatus = 404;
  for (const endpoint of endpoints) {
    const response = await input.net(endpoint, { headers: { accept: "application/json", ...headers } }, 1);
    lastStatus = response.status;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      continue;
    }
    const parsedJson: unknown = await response.json().catch(() => null);
    if (object(parsedJson)) {
      payload = parsedJson;
      break;
    }
  }
  if (!payload) {
    if (lastStatus === 404) {
      throw new PostfetchError(404, "Imgur post not found", "notFound");
    }
    throw new PostfetchError(lastStatus, `Imgur lookup failed: ${lastStatus}`, "unavailable");
  }

  const rawMedia = Array.isArray(payload.media) && payload.media.length > 0
    ? payload.media.filter(object)
    : [payload];
  const items: MediaItem[] = [];
  for (const [index, entry] of rawMedia.entries()) {
    const url = string(entry.url);
    if (!url || !isHttpUrl(url)) continue;
    const declaredMime = string(entry.mime_type);
    const isVideo = string(entry.type) === "video" || declaredMime?.startsWith("video/") === true || /\.mp4$/i.test(new URL(url).pathname);
    const { extension, mime } = isVideo
      ? { extension: "mp4", mime: "video/mp4" }
      : imageFormatFromUrl(url);
    const suffix = rawMedia.length > 1 ? `_${index + 1}` : "";
    items.push({
      filename: filename(`imgur_${ref.id}${suffix}.${extension}`),
      headers,
      id: string(entry.id) ?? ref.id,
      kind: isVideo ? "video" : "image",
      mime: declaredMime && declaredMime.includes("/") && !isVideo ? declaredMime : mime,
      platform: "imgur",
      url,
    });
  }
  if (items.length === 0) {
    throw new PostfetchError(404, "Imgur media not found", "notFound");
  }

  const account = object(payload.account) ? payload.account : null;
  const handle = account ? string(account.username) ?? undefined : undefined;
  return {
    archiveFilename: filename(`imgur_${ref.id}.zip`),
    comments: [],
    id: ref.id,
    items,
    metadata: {
      title: string(payload.title) ?? undefined,
      text: string(payload.description) ?? undefined,
      author: handle ? { handle } : undefined,
      createdAt: isoFromDateString(payload.created_at),
      likeCount: count(payload.upvote_count),
      commentCount: count(payload.comment_count),
      viewCount: count(payload.view_count),
      nsfw: bool(payload.is_mature),
      extra: { isAlbum: ref.isAlbum || rawMedia.length > 1 },
    },
    platform: "imgur",
  };
}

function parseImgurPageUrl(pathname: string): { id: string; isAlbum: boolean } | null {
  const album = pathname.match(/^\/a\/(?:[^/]+-)?([A-Za-z0-9]+)\/?$/);
  if (album) return { id: album[1], isAlbum: true };
  const gallery = pathname.match(/^\/gallery\/(?:[^/]+-)?([A-Za-z0-9]+)\/?$/);
  if (gallery) return { id: gallery[1], isAlbum: true };
  const single = pathname.match(/^\/([A-Za-z0-9]+)\/?$/);
  if (single) return { id: single[1], isAlbum: false };
  return null;
}
