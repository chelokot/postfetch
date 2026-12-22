import {
  count,
  decodeHtml,
  filename,
  isHttpUrl,
  isoFromDateString,
  object,
  PostfetchError,
  selectSizedGroups,
  string,
  type Json,
  type MediaItem,
  type PostComment,
  type PostMetadata,
  type PostfetchResult,
  type ResolveContext,
  type SizedCandidate,
} from "./internal";
import { browserUserAgent, navigationHeaders } from "./fingerprint";

type LinkedinPostKind = "activity" | "share" | "ugcPost";

type LinkedinPostReference = {
  id: string;
  kind: LinkedinPostKind;
};

export async function resolveLinkedin(input: ResolveContext): Promise<PostfetchResult> {
  const reference = await postReference(input);
  const pageUrl = `https://www.linkedin.com/feed/update/urn:li:${reference.kind}:${reference.id}`;
  const response = await input.net(pageUrl, { headers: navigationHeaders() });
  checkResponse(response);

  const html = await response.text();
  const post = linkedinPost(html);
  if (!post) {
    throw new PostfetchError(404, "LinkedIn post unavailable", "unavailable");
  }
  const canonical = string(post["@id"]);
  const canonicalReference = canonical ? postReferenceOrNull(canonical) : null;
  const id = canonicalReference?.id ?? reference.id;
  const metadata = linkedinMetadata(post);
  const groups = linkedinCandidateGroups(post, html, id, pageUrl);
  if (groups.length === 0 && !metadata.text && !metadata.title) {
    throw new Error("LinkedIn media url not found");
  }
  const items = groups.length === 0
    ? []
    : input.tryMaxBytes === undefined
      ? groups.map((group) => group[0].item)
      : await selectSizedGroups(input.net, groups, input.tryMaxBytes);
  return {
    archiveFilename: filename(`linkedin_${id}.zip`),
    comments: linkedinComments(post, pageUrl, input.comments),
    id,
    items,
    metadata,
    platform: "linkedin",
  };
}

export function linkedinMetadata(post: Json): PostMetadata {
  const author = linkedinAuthor(post);
  return {
    title: string(post.text) ?? string(post.name) ?? string(post.headline) ?? undefined,
    text: string(post.description) ?? string(post.articleBody) ?? string(post.text) ?? undefined,
    author: author
      ? {
          handle: linkedinHandle(string(author.url)) ?? undefined,
          name: string(author.name) ?? undefined,
        }
      : undefined,
    createdAt: isoFromDateString(post.datePublished ?? post.uploadDate),
    likeCount: interactionCount(post.interactionStatistic, "LikeAction"),
    commentCount: count(post.commentCount) ?? interactionCount(post.interactionStatistic, "CommentAction"),
  };
}

function checkResponse(response: Response): void {
  if (response.status === 404) {
    throw new PostfetchError(404, "LinkedIn post not found", "notFound");
  }
  if (response.status === 429 || response.status === 999) {
    throw new PostfetchError(429, "LinkedIn rate limit reached", "rateLimited");
  }
  if (!response.ok) {
    throw new PostfetchError(response.status, "LinkedIn post unavailable", "unavailable");
  }
  if (response.url.includes("/signup/") || response.url.includes("/login")) {
    throw new PostfetchError(401, "LinkedIn login required", "loginRequired");
  }
}

async function postReference(input: ResolveContext): Promise<LinkedinPostReference> {
  let url = input.url;
  if (new URL(url).hostname === "lnkd.in") {
    // Read the destination without fetching the post twice or following outbound links.
    const response = await input.net(url, { headers: navigationHeaders(), redirect: "manual" });
    await response.body?.cancel();
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      checkResponse(response);
    }
    url = response.headers.get("location") ?? "";
  }
  const reference = postReferenceOrNull(url);
  if (!reference) {
    throw new PostfetchError(400, "LinkedIn post id not found");
  }
  return reference;
}

function postReferenceOrNull(input: string): LinkedinPostReference | null {
  let pathname: string;
  try {
    const url = new URL(input);
    if (url.hostname !== "linkedin.com" && !url.hostname.endsWith(".linkedin.com")) {
      return null;
    }
    pathname = url.pathname.replace(/%3A/gi, ":");
  } catch {
    return null;
  }
  const urn = pathname.match(/\/(?:embed\/)?feed\/update\/urn:li:(activity|share|ugcpost):(\d+)\/?$/i);
  const post = pathname.match(/\/posts\/[^/]*-(activity|share|ugcpost)-(\d+)(?:-[^/]*)?\/?$/i);
  const match = urn ?? post;
  if (!match) {
    return null;
  }
  switch (match[1].toLowerCase()) {
    case "activity":
      return { id: match[2], kind: "activity" };
    case "share":
      return { id: match[2], kind: "share" };
    case "ugcpost":
      return { id: match[2], kind: "ugcPost" };
    default:
      return null;
  }
}

function linkedinAuthor(post: Json): Json | null {
  if (object(post.creator)) {
    return post.creator;
  }
  if (object(post.author)) {
    return post.author;
  }
  return null;
}

function linkedinPost(html: string): Json | null {
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/\btype=["']application\/ld\+json["']/i.test(match[1])) {
      continue;
    }
    const parsed = parseJson(match[2]);
    for (const entry of jsonLdEntries(parsed)) {
      if (hasSchemaType(entry, "VideoObject") || hasSchemaType(entry, "SocialMediaPosting")) {
        return entry;
      }
    }
  }
  return null;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    try {
      return JSON.parse(decodeHtml(value));
    } catch {
      return null;
    }
  }
}

function jsonLdEntries(value: unknown): Json[] {
  if (Array.isArray(value)) {
    return value.filter(object);
  }
  if (!object(value)) {
    return [];
  }
  return Array.isArray(value["@graph"]) ? value["@graph"].filter(object) : [value];
}

function hasSchemaType(value: Json, expected: string): boolean {
  const type = value["@type"];
  return type === expected || (Array.isArray(type) && type.includes(expected));
}

function linkedinCandidateGroups(post: Json, html: string, id: string, referer: string): SizedCandidate[][] {
  const headers = { referer, "user-agent": browserUserAgent() };
  if (hasSchemaType(post, "VideoObject")) {
    const videos = orderedVideoUrls(html);
    if (videos.length > 0) {
      return [videos.map((video) => ({
        quality: video.bitrate,
        item: { filename: filename(`linkedin_${id}.mp4`), headers, id, kind: "video", mime: "video/mp4", platform: "linkedin", url: video.url },
      }))];
    }
    const url = string(post.contentUrl);
    return url
      ? [[{ quality: 0, item: { filename: filename(`linkedin_${id}.mp4`), headers, id, kind: "video", mime: "video/mp4", platform: "linkedin", url } }]]
      : [];
  }
  const urls = imageUrls(post.image);
  return urls.map((url, index) => {
    const suffix = urls.length > 1 ? `_${index + 1}` : "";
    return [{ quality: 0, item: { filename: filename(`linkedin_${id}${suffix}.jpg`), headers, id, kind: "image", mime: "image/jpeg", platform: "linkedin", url } }];
  });
}

function orderedVideoUrls(html: string): Array<{ bitrate: number; url: string }> {
  const encoded = html.match(/<video\b[^>]*\bdata-sources=(["'])(.*?)\1[^>]*>/is)?.[2];
  if (!encoded) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeHtml(encoded));
  } catch {
    return [];
  }
  const sources = Array.isArray(parsed) ? parsed.filter(object) : [];
  const seen = new Set<string>();
  return sources
    .flatMap((source) => {
      const url = string(source.src);
      if (string(source.type) !== "video/mp4" || !url || seen.has(url)) {
        return [];
      }
      seen.add(url);
      return [{ bitrate: count(source["data-bitrate"]) ?? 0, url }];
    })
    .sort((left, right) => right.bitrate - left.bitrate);
}

function imageUrls(value: unknown): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  const collect = (node: unknown): void => {
    if (typeof node === "string") {
      const url = string(node);
      if (url && !seen.has(url)) {
        seen.add(url);
        urls.push(url);
      }
    } else if (Array.isArray(node)) {
      for (const entry of node) collect(entry);
    } else if (object(node)) {
      const url = string(node.url);
      if (url && !seen.has(url)) {
        seen.add(url);
        urls.push(url);
      }
    }
  };
  collect(value);
  return urls;
}

function linkedinComments(post: Json, pageUrl: string, limit: number | undefined): PostComment[] {
  if (!limit || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const raw = Array.isArray(post.comment) ? post.comment.filter(object) : object(post.comment) ? [post.comment] : [];
  const comments: PostComment[] = [];
  for (const [index, entry] of raw.entries()) {
    if (comments.length >= limit) break;
    const text = string(entry.text);
    if (!text) continue;
    const author = object(entry.author) ? entry.author : null;
    const rawAvatar = author && object(author.image) ? string(author.image.url) : author ? string(author.image) : null;
    const avatar = rawAvatar && isHttpUrl(rawAvatar) ? rawAvatar : undefined;
    const commentId = string(entry["@id"]) ?? String(index + 1);
    comments.push({
      id: commentId,
      url: string(entry.url) ?? pageUrl,
      items: [],
      metadata: {
        text,
        author: author
          ? {
              handle: linkedinHandle(string(author.url)) ?? undefined,
              name: string(author.name) ?? undefined,
              ...(avatar ? { avatar } : {}),
            }
          : undefined,
        createdAt: isoFromDateString(entry.datePublished),
        likeCount: interactionCount(entry.interactionStatistic, "LikeAction"),
      },
    });
  }
  return comments;
}

function interactionCount(value: unknown, action: string): number | undefined {
  const statistics = Array.isArray(value) ? value.filter(object) : object(value) ? [value] : [];
  const statistic = statistics.find((entry) => string(entry.interactionType)?.endsWith(`/${action}`));
  return statistic ? count(statistic.userInteractionCount) : undefined;
}

function linkedinHandle(value: string | null): string | null {
  if (!value) {
    return null;
  }
  try {
    return new URL(value).pathname.match(/^\/(?:company|in|showcase)\/([^/]+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}
