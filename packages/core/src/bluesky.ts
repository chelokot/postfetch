import { browserUserAgent } from "./fingerprint";
import { isMasterPlaylist, parseMaster, type HlsVariant } from "./hls";
import {
  asUrl,
  count,
  filename,
  imageFormatFromUrl,
  isHttpUrl,
  isoFromDateString,
  object,
  PostfetchError,
  string,
  type BlueskyExtra,
  type Json,
  type MediaItem,
  type Net,
  type PlatformResult,
  type PostComment,
  type PostMetadata,
  type ResolveContext,
} from "./internal";
import { ReplyTree } from "./reply-tree";

const BSKY_API = "https://public.api.bsky.app/xrpc";

export async function resolveBluesky(input: ResolveContext): Promise<PlatformResult<"bluesky", BlueskyExtra>> {
  const ref = parseBlueskyUrl(input.url);
  if (!ref) {
    throw new PostfetchError(400, "Bluesky post URL not recognized");
  }
  const did = ref.actor.startsWith("did:") ? ref.actor : await resolveHandle(input.net, ref.actor);
  const uri = `at://${did}/app.bsky.feed.post/${ref.rkey}`;
  const depth = input.comments && input.comments > 0 ? 6 : 0;
  const endpoint = new URL(`${BSKY_API}/app.bsky.feed.getPostThread`);
  endpoint.searchParams.set("uri", uri);
  endpoint.searchParams.set("depth", String(depth));
  endpoint.searchParams.set("parentHeight", "0");

  const response = await input.net(endpoint.href, {
    headers: { accept: "application/json", "user-agent": browserUserAgent() },
  });
  if (response.status === 404 || response.status === 400) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(404, "Bluesky post not found", "notFound");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(response.status, `Bluesky lookup failed: ${response.status}`, "unavailable");
  }
  const payload: unknown = await response.json().catch(() => null);
  const thread = object(payload) && object(payload.thread) ? payload.thread : null;
  if (!thread || string(thread.$type)?.includes("notFoundPost")) {
    throw new PostfetchError(404, "Bluesky post not found", "notFound");
  }
  if (string(thread.$type)?.includes("blockedPost")) {
    throw new PostfetchError(403, "Bluesky post is blocked or private", "private");
  }
  const post = object(thread.post) ? thread.post : null;
  if (!post) {
    throw new PostfetchError(404, "Bluesky post not found", "notFound");
  }

  const [items, comments] = await Promise.all([
    blueskyPostItems(input.net, post, ref.rkey, input.preferredWidth),
    blueskyComments(input.net, thread, post, input.comments, input.preferredWidth),
  ]);
  return {
    archiveFilename: filename(`bluesky_${ref.rkey}.zip`),
    comments,
    id: ref.rkey,
    items,
    metadata: blueskyMetadata(post),
    platform: "bluesky",
  };
}

function parseBlueskyUrl(input: string): { actor: string; rkey: string } | null {
  const match = asUrl(input).pathname.match(/^\/profile\/([^/]+)\/post\/([A-Za-z0-9]+)\/?$/);
  return match ? { actor: decodeURIComponent(match[1]), rkey: match[2] } : null;
}

async function resolveHandle(net: Net, handle: string): Promise<string> {
  const endpoint = new URL(`${BSKY_API}/com.atproto.identity.resolveHandle`);
  endpoint.searchParams.set("handle", handle);
  const response = await net(endpoint.href, {
    headers: { accept: "application/json", "user-agent": browserUserAgent() },
  });
  if (response.status === 400 || response.status === 404) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(404, "Bluesky handle not found", "notFound");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(response.status, `Bluesky handle lookup failed: ${response.status}`);
  }
  const payload: unknown = await response.json().catch(() => null);
  const did = object(payload) ? string(payload.did) : null;
  if (!did) {
    throw new PostfetchError(404, "Bluesky handle not found", "notFound");
  }
  return did;
}

function rkeyFromUri(uri: string | null): string | null {
  if (!uri) return null;
  const parts = uri.split("/");
  return parts.length >= 5 ? parts[4] || null : null;
}

export function blueskyMetadata(post: Json): PostMetadata & { extra?: BlueskyExtra } {
  const author = object(post.author) ? post.author : null;
  const record = object(post.record) ? post.record : null;
  const rawAvatar = author ? string(author.avatar) : null;
  const avatar = rawAvatar && isHttpUrl(rawAvatar) ? rawAvatar : undefined;
  const extra: BlueskyExtra = {};

  const reply = record && object(record.reply) && object(record.reply.parent) ? record.reply.parent : null;
  const replyToId = reply ? rkeyFromUri(string(reply.uri)) : null;
  if (replyToId) extra.replyToId = replyToId;

  const quoteCount = count(post.quoteCount);
  if (quoteCount !== undefined) extra.quoteCount = quoteCount;

  const quoted = quotedRecordView(post.embed);
  const quotedId = quoted ? rkeyFromUri(string(quoted.uri)) : null;
  if (quoted && quotedId) {
    extra.quotedPost = {
      id: quotedId,
      metadata: blueskyQuotedMetadata(quoted),
    };
  }

  return {
    text: record ? string(record.text) ?? undefined : undefined,
    author: author
      ? {
          handle: string(author.handle) ?? undefined,
          name: string(author.displayName) ?? undefined,
          ...(avatar ? { avatar } : {}),
        }
      : undefined,
    createdAt: isoFromDateString(record?.createdAt ?? post.indexedAt),
    likeCount: count(post.likeCount),
    commentCount: count(post.replyCount),
    shareCount: count(post.repostCount),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

function blueskyQuotedMetadata(quoted: Json): PostMetadata & { extra?: BlueskyExtra } {
  const author = object(quoted.author) ? quoted.author : null;
  const value = object(quoted.value) ? quoted.value : null;
  const rawAvatar = author ? string(author.avatar) : null;
  const avatar = rawAvatar && isHttpUrl(rawAvatar) ? rawAvatar : undefined;
  return {
    text: value ? string(value.text) ?? undefined : undefined,
    author: author
      ? {
          handle: string(author.handle) ?? undefined,
          name: string(author.displayName) ?? undefined,
          ...(avatar ? { avatar } : {}),
        }
      : undefined,
    createdAt: isoFromDateString(value?.createdAt ?? quoted.indexedAt),
    likeCount: count(quoted.likeCount),
    commentCount: count(quoted.replyCount),
    shareCount: count(quoted.repostCount),
  };
}

function quotedRecordView(embed: unknown): Json | null {
  if (!object(embed)) return null;
  const type = string(embed.$type) ?? "";
  const record = type.includes("recordWithMedia") && object(embed.record) && object(embed.record.record)
    ? embed.record.record
    : type.includes("record") && object(embed.record)
      ? embed.record
      : null;
  return record && string(record.$type)?.includes("viewRecord") ? record : null;
}

async function blueskyPostItems(net: Net, post: Json, rkey: string, preferredWidth: number): Promise<MediaItem[]> {
  const own = await embedItems(net, post.embed, rkey, preferredWidth);
  const quoted = quotedRecordView(post.embed);
  if (!quoted) return own;
  const quotedId = rkeyFromUri(string(quoted.uri)) ?? rkey;
  const embeds = Array.isArray(quoted.embeds) ? quoted.embeds : [];
  const quotedItems = (await Promise.all(embeds.map((embed) => embedItems(net, embed, quotedId, preferredWidth)))).flat();
  return [...own, ...quotedItems];
}

async function embedItems(net: Net, embed: unknown, id: string, preferredWidth: number): Promise<MediaItem[]> {
  if (!object(embed)) return [];
  const type = string(embed.$type) ?? "";
  if (type.includes("recordWithMedia")) {
    return embedItems(net, embed.media, id, preferredWidth);
  }
  const headers = { "user-agent": browserUserAgent() };
  if (type.includes("images") && Array.isArray(embed.images)) {
    const images = embed.images.filter(object);
    return images.flatMap((image, index) => {
      const url = string(image.fullsize) ?? string(image.thumb);
      if (!url || !isHttpUrl(url)) return [];
      const { extension, mime } = imageFormatFromUrl(url);
      const suffix = images.length > 1 ? `_${index + 1}` : "";
      return [{
        filename: filename(`bluesky_${id}${suffix}.${extension}`),
        headers,
        id,
        kind: "image" as const,
        mime,
        platform: "bluesky" as const,
        url,
      }];
    });
  }
  if (type.includes("video")) {
    const playlist = string(embed.playlist);
    if (!playlist || !isHttpUrl(playlist)) return [];
    const resolved = await resolveBlueskyHls(net, playlist, headers, preferredWidth);
    return [{
      filename: filename(`bluesky_${id}.mp4`),
      headers,
      hls: true,
      id,
      kind: "video",
      mime: "video/mp4",
      platform: "bluesky",
      url: resolved.video,
      ...(resolved.audio ? { audio: { headers, url: resolved.audio } } : {}),
    }];
  }
  if (type.includes("external") && object(embed.external)) {
    const thumb = string(embed.external.thumb);
    if (!thumb || !isHttpUrl(thumb)) return [];
    const { extension, mime } = imageFormatFromUrl(thumb);
    return [{
      filename: filename(`bluesky_${id}_preview.${extension}`),
      headers,
      id,
      kind: "image",
      mime,
      platform: "bluesky",
      role: "linkPreview",
      url: thumb,
    }];
  }
  return [];
}

async function resolveBlueskyHls(
  net: Net,
  masterUrl: string,
  headers: HeadersInit,
  preferredWidth: number,
): Promise<{ audio?: string; video: string }> {
  const response = await net(masterUrl, { headers }).catch(() => null);
  if (!response?.ok) {
    await response?.body?.cancel().catch(() => {});
    return { video: masterUrl };
  }
  const text = await response.text().catch(() => "");
  if (!isMasterPlaylist(text)) {
    return { video: masterUrl };
  }
  const master = parseMaster(text, masterUrl);
  const variant = master.variants.reduce<HlsVariant | null>((best, candidate) => {
    if (!best) return candidate;
    return Math.abs(candidate.width - preferredWidth) < Math.abs(best.width - preferredWidth) ? candidate : best;
  }, null);
  if (!variant) return { video: masterUrl };
  const audio = variant.audioGroup ? master.audio[variant.audioGroup] : undefined;
  return { video: variant.url, ...(audio ? { audio } : {}) };
}

async function blueskyComments(
  net: Net,
  rootThread: Json,
  rootPost: Json,
  limit: number | undefined,
  preferredWidth: number,
): Promise<PostComment[]> {
  if (!limit || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const rootUri = string(rootPost.uri);
  if (!rootUri) return [];
  const rootAuthorDid = object(rootPost.author) ? string(rootPost.author.did) : null;
  const tree = new ReplyTree<Json>(rootUri);

  const visit = (node: Json, parentUri: string): void => {
    const replies = Array.isArray(node.replies) ? node.replies.filter(object) : [];
    for (const replyNode of replies) {
      const replyPost = object(replyNode.post) ? replyNode.post : null;
      const replyUri = replyPost ? string(replyPost.uri) : null;
      if (!replyPost || !replyUri) continue;
      const authorDid = object(replyPost.author) ? string(replyPost.author.did) : null;
      const byAuthor = Boolean(rootAuthorDid && authorDid && authorDid === rootAuthorDid);
      tree.add({ id: replyUri, parentId: parentUri, byAuthor, value: replyPost });
      visit(replyNode, replyUri);
    }
  };
  visit(rootThread, rootUri);

  const selected = tree.select(limit);
  return Promise.all(
    selected.map(async ({ value }) => {
      const uri = string(value.uri) ?? "";
      const rkey = rkeyFromUri(uri) ?? "reply";
      const author = object(value.author) ? value.author : null;
      const handle = author ? string(author.handle) : null;
      const items = await blueskyPostItems(net, value, rkey, preferredWidth);
      return {
        id: rkey,
        url: handle ? `https://bsky.app/profile/${encodeURIComponent(handle)}/post/${rkey}` : `https://bsky.app`,
        items,
        metadata: blueskyMetadata(value),
      };
    }),
  );
}
