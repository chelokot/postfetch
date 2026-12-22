import {
  asUrl,
  bool,
  count,
  decodeHtml,
  filename,
  hostMatches,
  isHttpUrl,
  isoFromEpochSeconds,
  number,
  object,
  orderedVersions,
  PostfetchError,
  reasonStatus,
  selectSizedGroups,
  string,
  type InstagramExtra,
  type PostComment,
  type PostMetadata,
  type PostfetchReason,
  type ResolveContext,
  type Net,
  type Json,
  type PostfetchResult,
  type MediaItem,
  type SizedCandidate,
} from "./internal";
import { browserFingerprint, browserUserAgent, instagramAppUserAgent, navigationHeaders } from "./fingerprint";

const appId = "936619743392459";

function mobileHeaders(): Record<string, string> {
  return {
    "accept-language": "en-US",
    "content-length": "0",
    "user-agent": instagramAppUserAgent(),
    "x-fb-client-ip": "True",
    "x-fb-http-engine": "Liger",
    "x-fb-server-cluster": "True",
    "x-ig-app-locale": "en_US",
    "x-ig-device-locale": "en_US",
    "x-ig-mapped-locale": "en_US",
  };
}

function embedHeaders(): Record<string, string> {
  const fingerprint = browserFingerprint();
  return {
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
    "Accept-Language": fingerprint.acceptLanguage,
    "Cache-Control": "max-age=0",
    Dnt: "1",
    Priority: "u=0, i",
    "Sec-Ch-Ua": fingerprint.secChUa,
    "Sec-Ch-Ua-Mobile": "?0",
    "Sec-Ch-Ua-Platform": fingerprint.secChUaPlatform,
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
    "User-Agent": fingerprint.userAgent,
  };
}

export async function resolveInstagram(input: ResolveContext): Promise<PostfetchResult> {
  let resolvedUrl: string;
  try {
    resolvedUrl = await resolveShareUrl(input.net, input.url);
  } catch (error) {
    if (error instanceof PostfetchError && error.reason === "loginRequired") {
      const shareId = asUrl(input.url).pathname.split("/").filter(Boolean).at(-1) ?? "post";
      const fallback = await downloadgramFallback(input.net, input.url, shareId);
      if (fallback) return fallback;
    }
    throw error;
  }
  const code = shortcode(resolvedUrl);
  const videoRequired = /\/(?:reel|reels|tv)\//.test(asUrl(resolvedUrl).pathname);
  const page = await pageMedia(input.net, code, input.preferredWidth);
  type OembedResult = { body: string; mediaId: string | null; status: number | null };
  let oembedPromise: Promise<OembedResult> | undefined;
  const getOembed = () => oembedPromise ??= fetchOembed(input.net, code);
  let mobile: Promise<Json | null> | undefined;
  const getMobile = () => mobile ??= mobileMedia(input.net, code, input.preferredWidth, page.media, getOembed);
  const resolvers: Array<() => Promise<Json | null>> = [
    async () => page.media,
    getMobile,
    () => embedMedia(input.net, code),
    () => graphqlMedia(input.net, code, page.response),
  ];
  let media: Json | null = null;
  for (const resolve of resolvers) {
    const candidate = await resolve();
    if (candidate && (!videoRequired || mediaGroups(candidate, code, input.preferredWidth).some((group) => group[0].item.kind === "video"))) {
      media = candidate;
      break;
    }
  }
  if (!media) {
    const unavailable = await instagramUnavailable(getOembed, code, page.reason);
    if (unavailable.reason === "ageRestricted" || unavailable.reason === "loginRequired") {
      const fallback = await downloadgramFallback(input.net, resolvedUrl, code);
      if (fallback) return fallback;
    }
    throw unavailable;
  }
  const groups = mediaGroups(media, code, input.preferredWidth);
  if (groups.length === 0) {
    throw new Error("Instagram media url not found");
  }
  const items = input.tryMaxBytes === undefined
    ? groups.map((group) => group[0].item)
    : await selectSizedGroups(input.net, groups, input.tryMaxBytes);
  // The logged-out page often omits music_metadata altogether. Ask the mobile
  // endpoint once for that post's soundtrack, retaining the page's visuals and
  // metadata even when the optional lookup is gated or fails. An explicit null
  // means there is no soundtrack; a video's audio is already in its MP4.
  if (soundtrackEligible(items) && !items.some((item) => item.kind === "audio") &&
      media.music_metadata === undefined && !object(media.clips_metadata)) {
    const richer = await getMobile().catch(() => null);
    const samePost = richer && (string(richer.code) ? richer.code === code :
      string(richer.pk) !== null && string(richer.pk) === string(media.pk));
    const audio = samePost ? instagramAudio(richer, code) : null;
    if (audio) items.push(audio);
  }
  return {
    archiveFilename: filename(`instagram_${code}.zip`),
    comments: instagramComments(media, code, input.comments),
    id: code,
    items,
    metadata: instagramMetadata(media),
    platform: "instagram",
  };
}

function instagramComments(media: Json, code: string, limit: number | undefined): PostComment[] {
  if (!limit || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const postOwner = object(media.user) ? string(media.user.username)?.toLowerCase()
    : object(media.owner) ? string(media.owner.username)?.toLowerCase()
    : undefined;
  const rawList: Json[] = [];
  if (Array.isArray(media.preview_comments)) {
    rawList.push(...media.preview_comments.filter(object));
  }
  if (Array.isArray(media.comments)) {
    rawList.push(...media.comments.filter(object));
  }
  for (const edgeKey of ["edge_media_to_parent_comment", "edge_media_to_comment"] as const) {
    const conn = object(media[edgeKey]) && Array.isArray(media[edgeKey].edges) ? media[edgeKey].edges : [];
    for (const edge of conn) {
      if (object(edge) && object(edge.node)) rawList.push(edge.node);
    }
  }
  const seen = new Set<string>();
  const byAuthor: PostComment[] = [];
  const others: PostComment[] = [];
  for (const entry of rawList) {
    const id = string(entry.pk) ?? string(entry.id);
    const text = string(entry.text);
    if (!id || !text || seen.has(id)) continue;
    seen.add(id);
    const user = object(entry.user) ? entry.user : object(entry.owner) ? entry.owner : null;
    const handle = user ? string(user.username) : null;
    const rawAvatar = user ? string(user.profile_pic_url) : null;
    const avatar = rawAvatar && isHttpUrl(rawAvatar) ? rawAvatar : undefined;
    const comment: PostComment = {
      id,
      url: `https://www.instagram.com/p/${code}/c/${id}/`,
      items: [],
      metadata: {
        text,
        author: user
          ? {
              handle: handle ?? undefined,
              name: string(user.full_name) ?? undefined,
              verified: bool(user.is_verified),
              ...(avatar ? { avatar } : {}),
            }
          : undefined,
        createdAt: isoFromEpochSeconds(entry.created_at ?? entry.created_at_utc),
        likeCount: count(entry.comment_like_count) ?? edgeCount(entry.edge_liked_by),
      },
    };
    if (postOwner && handle?.toLowerCase() === postOwner) {
      byAuthor.push(comment);
    } else {
      others.push(comment);
    }
  }
  return [...byAuthor, ...others].slice(0, limit);
}

async function fetchOembed(net: Net, code: string): Promise<{ body: string; mediaId: string | null; status: number | null }> {
  const url = new URL("https://i.instagram.com/api/v1/oembed/");
  url.searchParams.set("url", `https://www.instagram.com/p/${code}/`);
  const response = await net(url.href, { headers: mobileHeaders() }, 1).catch(() => null);
  if (!response) {
    return { body: "", mediaId: null, status: null };
  }
  const body = await response.text().catch(() => "");
  let id: string | null = null;
  if (response.ok) {
    try {
      const parsed: unknown = JSON.parse(body);
      id = object(parsed) ? string(parsed.media_id) : null;
    } catch {
      id = null;
    }
  }
  return { body, mediaId: id, status: response.status };
}

async function instagramUnavailable(
  getOembed: () => Promise<{ body: string; mediaId: string | null; status: number | null }>,
  code: string,
  pageReason?: PostfetchReason,
): Promise<PostfetchError> {
  const oembed = await getOembed();
  // The page can identify an age gate even when oembed only reports a generic
  // geoblock_required error with no MIN_AGE_ACCOUNT marker.
  const reason = pageReason ?? instagramUnavailableReason(oembed.status ?? 0, oembed.body, code);
  // Carry the oembed status so an unclassified failure still leaves a raw clue
  // (200 = post is public but no media could be parsed; 429 = throttled; …).
  const probe = oembed.status !== null ? `oembed ${oembed.status}` : "oembed unreachable";
  return new PostfetchError(reasonStatus(reason), `Instagram post unavailable: ${reason} (${probe})`, reason);
}

// Classifies why the post is gone from the oembed endpoint, which returns a
// telling status and body (404 when removed; 429 when throttled; 400 with a
// MIN_AGE_ACCOUNT block for 18+ accounts) while the media endpoints just come
// back empty. Share links to posts from private accounts carry a long
// shortcode, and oembed answers those with the same 404 as a removed post.
export function instagramUnavailableReason(status: number, body: string, code?: string): PostfetchReason {
  if (status === 404) {
    return code && isPrivateShortcode(code) ? "private" : "notFound";
  }
  if (status === 429) {
    return "rateLimited";
  }
  if (status !== 0 && status < 400) {
    return "unavailable";
  }
  if (/MIN_AGE_ACCOUNT|under 18|age[- ]restricted/i.test(body)) {
    return "ageRestricted";
  }
  if (/private account|"is_private":\s*true|account is private/i.test(body)) {
    return "private";
  }
  if (/log in|login_required|not logged/i.test(body)) {
    return "loginRequired";
  }
  return "unavailable";
}

// Public shortcodes are at most 11 characters; private share links append an
// owner-scoped suffix (for example 39 characters in total).
function isPrivateShortcode(code: string): boolean {
  return code.length > 11;
}

export function instagramMetadata(media: Json): PostMetadata & { extra?: InstagramExtra } {
  const user = object(media.user) ? media.user : object(media.owner) ? media.owner : null;
  const countsHidden = bool(media.like_and_view_counts_disabled);
  return {
    text: instagramCaption(media),
    author: user
      ? {
          handle: string(user.username) ?? undefined,
          name: string(user.full_name) ?? undefined,
          verified: bool(user.is_verified),
        }
      : undefined,
    createdAt: isoFromEpochSeconds(media.taken_at ?? media.taken_at_timestamp),
    likeCount: countsHidden ? undefined : count(media.like_count) ?? edgeCount(media.edge_media_preview_like) ?? edgeCount(media.edge_liked_by),
    commentCount: count(media.comment_count) ?? edgeCount(media.edge_media_to_comment) ?? edgeCount(media.edge_media_to_parent_comment),
    viewCount: countsHidden ? undefined : count(media.play_count) ?? count(media.view_count) ?? count(media.video_view_count),
    extra: {
      productType: string(media.product_type) ?? undefined,
      countsHidden,
      location: object(media.location) ? string(media.location.name) ?? undefined : undefined,
    },
  };
}

// Caption arrives as an object ({ text }), a bare string, or the GraphQL
// edge_media_to_caption edge list, depending on which endpoint resolved the post.
function instagramCaption(media: Json): string | undefined {
  if (object(media.caption)) {
    return string(media.caption.text) ?? undefined;
  }
  const direct = string(media.caption);
  if (direct) {
    return direct;
  }
  const edges =
    object(media.edge_media_to_caption) && Array.isArray(media.edge_media_to_caption.edges) ? media.edge_media_to_caption.edges : [];
  const node = object(edges[0]) && object(edges[0].node) ? edges[0].node : null;
  return node ? string(node.text) ?? undefined : undefined;
}

function edgeCount(value: unknown): number | undefined {
  return object(value) ? count(value.count) : undefined;
}

const shareRedirectStatuses = new Set([301, 302, 303, 307, 308]);
const maxShareRedirects = 5;

function isInstagramHost(host: string): boolean {
  return hostMatches(host, "instagram.com");
}

function isShareUrl(input: string): boolean {
  const path = asUrl(input).pathname.split("/").filter(Boolean);
  return path[0]?.toLowerCase() === "share";
}

function postShortcode(input: string): string | null {
  const path = asUrl(input).pathname.split("/").filter(Boolean);
  if (path[0]?.toLowerCase() === "share") {
    return null;
  }
  const index = path.findIndex((part) => part === "p" || part === "reel" || part === "reels" || part === "tv");
  return index >= 0 ? path[index + 1] ?? null : null;
}

function unwrapLoginNext(url: URL): string | null {
  if (!url.pathname.startsWith("/accounts/login")) {
    return null;
  }
  const next = url.searchParams.get("next");
  if (!next) {
    return null;
  }
  try {
    const resolved = new URL(next, url);
    return isInstagramHost(resolved.hostname) ? resolved.href : null;
  } catch {
    return null;
  }
}

function shareRedirectHeaders(): Record<string, string> {
  return {
    "accept-language": "en-US",
    "user-agent": instagramAppUserAgent(),
  };
}

// Instagram /share/<token> (and /share/reel/<token>, /share/p/<token>, ...)
// links carry an opaque share token rather than the post shortcode. With a
// non-browser user-agent, Instagram answers with a 302 redirect whose Location
// contains the canonical /reel/<shortcode>/ or /p/<shortcode>/ URL.
async function resolveShareUrl(net: Net, input: string): Promise<string> {
  if (!isShareUrl(input)) {
    return input;
  }
  let current = input;
  for (let hop = 0; hop < maxShareRedirects; hop += 1) {
    const response = await net(current, { headers: shareRedirectHeaders(), redirect: "manual" });
    if (response.status === 429) {
      await response.body?.cancel();
      throw new PostfetchError(429, "Instagram share link rate limited", "rateLimited");
    }
    const location = shareRedirectStatuses.has(response.status) ? response.headers.get("location") : null;
    if (location) {
      await response.body?.cancel();
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, current);
      } catch {
        break;
      }
      if (!isInstagramHost(nextUrl.hostname)) {
        break;
      }
      const unwrapped = unwrapLoginNext(nextUrl);
      if (nextUrl.pathname.startsWith("/accounts/login") && !unwrapped) {
        throw new PostfetchError(401, "Instagram share link requires login", "loginRequired");
      }
      current = unwrapped ?? nextUrl.href;
      if (postShortcode(current)) {
        return current;
      }
      if (!isShareUrl(current)) {
        break;
      }
      continue;
    }
    if (response.url) {
      try {
        const finalUrl = new URL(response.url);
        if (isInstagramHost(finalUrl.hostname)) {
          const unwrapped = unwrapLoginNext(finalUrl);
          const candidate = unwrapped ?? finalUrl.href;
          if (postShortcode(candidate)) {
            await response.body?.cancel();
            return candidate;
          }
        }
      } catch {
        // Ignore malformed response.url from test stubs.
      }
    }
    await response.body?.cancel();
    break;
  }
  throw new PostfetchError(404, "Instagram share link unavailable: notFound", "notFound");
}

function shortcode(input: string): string {
  const path = asUrl(input).pathname.split("/").filter(Boolean);
  const index = path.findIndex((part) => part === "p" || part === "reel" || part === "reels" || part === "tv");
  const code = index >= 0 ? path[index + 1] : path[path.length - 1];
  if (!code) {
    throw new Error("Instagram shortcode not found");
  }
  return code;
}

type PageSnapshot = { headers: Headers; html: string };

async function pageMedia(
  net: Net,
  code: string,
  preferredWidth: number,
): Promise<{ media: Json | null; reason?: PostfetchReason; response?: PageSnapshot }> {
  const response = await net(`https://www.instagram.com/p/${code}/`, { headers: navigationHeaders() });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { media: null };
  }
  const html = await response.text();
  const media = inlineMedia(html, code);
  const reason = media && object(media.gating_ruling)
    ? instagramUnavailableReason(400, JSON.stringify(media.gating_ruling))
    : "unavailable";
  return {
    media: media && mediaGroups(media, code, preferredWidth).length > 0 ? media : null,
    reason: reason === "unavailable" ? undefined : reason,
    response: { headers: response.headers, html },
  };
}

function inlineMedia(html: string, code: string): Json | null {
  for (const match of html.matchAll(/<script type="application\/json"[^>]*>(.*?)<\/script>/gs)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    const media = searchMedia(parsed, code);
    if (media) {
      return media;
    }
  }
  return null;
}

function searchMedia(node: unknown, code: string): Json | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const media = searchMedia(child, code);
      if (media) {
        return media;
      }
    }
    return null;
  }
  if (!object(node)) {
    return null;
  }
  const hasMedia =
    Array.isArray(node.video_versions) ||
    Array.isArray(node.carousel_media) ||
    (object(node.image_versions2) && Array.isArray(node.image_versions2.candidates));
  if ((hasMedia || object(node.gating_ruling)) && node.code === code) {
    return node;
  }
  for (const key in node) {
    const media = searchMedia(node[key], code);
    if (media) {
      return media;
    }
  }
  return null;
}

async function mobileMedia(
  net: Net,
  code: string,
  preferredWidth: number,
  hint: Json | null | undefined,
  getOembed: () => Promise<{ mediaId: string | null }>,
): Promise<Json | null> {
  const id = string(hint?.pk) ?? string(hint?.id) ?? (await getOembed()).mediaId;
  if (!id) {
    return null;
  }
  const media = await mobileInfo(net, id);
  return media && mediaGroups(media, code, preferredWidth).length > 0 ? media : null;
}

async function mobileInfo(net: Net, mediaId: string): Promise<Json | null> {
  const response = await net(`https://i.instagram.com/api/v1/media/${mediaId}/info/`, {
    headers: mobileHeaders(),
  }, 1);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const payload = await response.json().catch(() => null);
  const items = object(payload) && Array.isArray(payload.items) ? payload.items : [];
  const first = items[0];
  return object(first) ? first : null;
}

async function embedMedia(net: Net, code: string): Promise<Json | null> {
  const response = await net(`https://www.instagram.com/p/${code}/embed/captioned/`, {
    headers: embedHeaders(),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const html = await response.text();
  const init = html.match(/"init",\[\],\[(.*?)\]\],/s)?.[1];
  if (!init) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(init);
  } catch {
    return null;
  }
  const contextJson = object(parsed) ? string(parsed.contextJSON) : null;
  if (!contextJson) {
    return null;
  }
  let context: unknown;
  try {
    context = JSON.parse(contextJson);
  } catch {
    return null;
  }
  if (!object(context)) {
    return null;
  }
  const embedded = object(context.context) && object(context.context.media) ? context.context.media : null;
  const gqlMedia = gqlShortcodeMedia(context);
  return embedded ?? gqlMedia;
}

async function graphqlMedia(net: Net, code: string, pageSnapshot?: PageSnapshot): Promise<Json | null> {
  const params = await graphqlParams(net, code, pageSnapshot);
  if (!params) {
    return null;
  }
  const body = new URLSearchParams({
    ...params.body,
    av: "0",
    doc_id: "26130443479876713",
    fb_api_caller_class: "RelayModern",
    fb_api_req_friendly_name: "PolarisPostRootQuery",
    server_timestamps: "true",
    variables: JSON.stringify({ shortcode: code }),
  });
  const response = await net("https://www.instagram.com/graphql/query", {
    body,
    headers: {
      ...embedHeaders(),
      ...params.headers,
      "X-FB-Friendly-Name": "PolarisPostRootQuery",
      "X-Requested-With": "XMLHttpRequest",
      "content-type": "application/x-www-form-urlencoded",
    },
    method: "POST",
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const payload = await response.json().catch(() => null);
  const data = object(payload) && object(payload.data) ? payload.data : null;
  return data ? gqlShortcodeMedia(data) : null;
}

async function graphqlParams(
  net: Net,
  code: string,
  pageSnapshot?: PageSnapshot,
): Promise<{ body: Record<string, string>; headers: Record<string, string> } | null> {
  let headers: Headers;
  let html: string;
  if (pageSnapshot) {
    headers = pageSnapshot.headers;
    html = pageSnapshot.html;
  } else {
    const response = await net(`https://www.instagram.com/p/${code}/`, {
      headers: embedHeaders(),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    headers = response.headers;
    html = await response.text();
  }
  const site = entryObject("SiteData", html);
  const polaris = entryObject("PolarisSiteData", html);
  const web = entryObject("DGWWebConfig", html);
  const push = entryObject("InstagramWebPushInfo", html);
  const lsd = entryObject("LSD", html)?.token ?? randomToken();
  const csrf = entryObject("InstagramSecurityConfig", html)?.csrf_token;
  const cookie = instagramCookies(headers, {
    csrftoken: string(csrf),
    dpr: "2",
    ig_did: string(polaris?.device_id),
    ig_nrcb: "1",
    mid: string(polaris?.machine_id),
    wd: "1280x720",
  });
  return {
    headers: {
      "X-CSRFToken": string(csrf) ?? "",
      "X-FB-LSD": string(lsd) ?? randomToken(),
      "X-Bloks-Version-Id": string(entryObject("WebBloksVersioningID", html)?.versioningID) ?? "",
      cookie,
      "x-asbd-id": "129477",
      "x-ig-app-id": string(web?.appId) ?? appId,
    },
    body: {
      __a: "1",
      __ccg: "EXCELLENT",
      __comet_req: String(queryNumber("__comet_req", html) ?? 7),
      __csr: randomToken(154),
      __d: "www",
      __dyn: randomToken(154),
      __hs: string(site?.haste_session) ?? "20126.HYP:instagram_web_pkg.2.1...0",
      __hsi: string(site?.hsi) ?? "7436540909012459023",
      __req: "b",
      __rev: string(push?.rollout_hash) ?? "1019933358",
      __s: `::${Math.random().toString(36).replace(/\d/g, "").slice(2, 8)}`,
      __spin_b: string(site?.__spin_b) ?? "trunk",
      __spin_r: string(site?.__spin_r) ?? "1019933358",
      __spin_t: String(number(site?.__spin_t) ?? Math.floor(Date.now() / 1000)),
      __user: "0",
      av: "0",
      dpr: "2",
      jazoest: String(queryNumber("jazoest", html) ?? Math.floor(Math.random() * 10000)),
      lsd: string(lsd) ?? randomToken(),
    },
  };
}

function gqlShortcodeMedia(data: Json): Json | null {
  const webInfo = object(data.xdt_api__v1__media__shortcode__web_info) ? data.xdt_api__v1__media__shortcode__web_info : null;
  const webItems = webInfo && Array.isArray(webInfo.items) ? webInfo.items : [];
  const webMedia = webItems[0];
  if (object(webMedia)) {
    return webMedia;
  }
  const media = data.gql_data && object(data.gql_data)
    ? data.gql_data.shortcode_media ?? data.gql_data.xdt_shortcode_media
    : data.shortcode_media ?? data.xdt_shortcode_media;
  return object(media) ? media : null;
}

function mediaGroups(media: Json, code: string, preferredWidth: number): SizedCandidate[][] {
  const sidecar = object(media.edge_sidecar_to_children) && Array.isArray(media.edge_sidecar_to_children.edges)
    ? media.edge_sidecar_to_children.edges
    : [];
  const oldGroups = sidecar.flatMap((edge, index) => {
    const node = object(edge) && object(edge.node) ? edge.node : null;
    const candidates = node ? instagramCandidates(node, code, index + 1, preferredWidth) : [];
    return candidates.length > 0 ? [candidates] : [];
  });
  const carousel = Array.isArray(media.carousel_media) ? media.carousel_media.filter(object) : [];
  const newGroups = carousel.flatMap((item, index) => {
    const candidates = instagramCandidates(item, code, index + 1, preferredWidth);
    return candidates.length > 0 ? [candidates] : [];
  });
  const single = instagramCandidates(media, code, null, preferredWidth);
  const groups = oldGroups.length > 0 ? oldGroups : newGroups.length > 0 ? newGroups : single.length > 0 ? [single] : [];
  const primary = groups.map((group) => group[0].item);
  const audio = soundtrackEligible(primary) ? instagramAudio(media, code) : null;
  return audio ? [...groups, [{ item: audio, quality: 0 }]] : groups;
}

function soundtrackEligible(items: MediaItem[]): boolean {
  return items.length > 1 || items[0]?.kind === "image";
}

// Normalize Instagram's field names to the same trailing audio item used by
// other resolvers. Consumers can build a slideshow without platform branches.
function instagramAudio(media: Json, code: string): MediaItem | null {
  const metadata = object(media.music_metadata) ? media.music_metadata : object(media.clips_metadata) ? media.clips_metadata : null;
  if (!metadata) return null;
  const info = object(metadata.music_info) ? metadata.music_info : null;
  const consumption = info && object(info.music_consumption_info) ? info.music_consumption_info : null;
  if (consumption?.should_mute_audio === true) return null;
  const asset = info && object(info.music_asset_info) ? info.music_asset_info : null;
  const original = object(metadata.original_sound_info) ? metadata.original_sound_info : null;
  const selected = [asset, original].find((value) => value &&
    (string(value.progressive_download_url) ?? string(value.fast_start_progressive_download_url)));
  const url = selected && (string(selected.progressive_download_url) ?? string(selected.fast_start_progressive_download_url));
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const start = number(consumption?.audio_asset_start_time_in_ms);
  const duration = number(consumption?.overlap_duration_in_ms);
  const clip = (start !== null && start >= 0) || (duration !== null && duration > 0)
    ? { start: Math.max(0, start ?? 0) / 1000, ...(duration !== null && duration > 0 ? { duration: duration / 1000 } : {}) }
    : undefined;
  return {
    filename: filename(`instagram_${code}_audio.m4a`),
    headers: { "user-agent": browserUserAgent() },
    id: code,
    kind: "audio",
    mime: "audio/mp4",
    platform: "instagram",
    url,
    ...(clip && { clip }),
  };
}

function instagramCookies(headers: Headers, fallback: Record<string, string | null>): string {
  const getter = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const raw = typeof getter === "function" ? getter.call(headers) : headers.get("set-cookie")?.split(/,(?=[^;]+?=)/) ?? [];
  const cookies = new Map<string, string>();
  for (const value of raw) {
    const pair = value.split(";", 1)[0]?.trim();
    const separator = pair?.indexOf("=") ?? -1;
    if (pair && separator > 0) {
      cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
  }
  for (const [name, value] of Object.entries(fallback)) {
    if (value && !cookies.has(name)) {
      cookies.set(name, value);
    }
  }
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

function instagramCandidates(media: Json, code: string, index: number | null, preferredWidth: number): SizedCandidate[] {
  const suffix = index === null ? "" : `_${index}`;
  const versions = orderedVersions(media.video_versions, preferredWidth);
  const fallbackVideo = string(media.video_url);
  if (versions.length > 0 || fallbackVideo) {
    const urls = versions.length > 0
      ? versions
      : [{ url: fallbackVideo!, width: null }];
    const headers = { "user-agent": browserUserAgent() };
    return urls.map((entry, rank) => ({
      quality: entry.width ?? urls.length - rank,
      item: {
        filename: filename(`instagram_${code}${suffix}.mp4`),
        headers,
        id: code,
        kind: "video" as const,
        mime: "video/mp4",
        platform: "instagram" as const,
        url: entry.url,
      },
    }));
  }
  const image = selectImage(media);
  return image
    ? [{
      quality: 0,
      item: {
        filename: filename(`instagram_${code}${suffix}.jpg`),
        headers: { "user-agent": browserUserAgent() },
        id: code,
        kind: "image",
        mime: "image/jpeg",
        platform: "instagram",
        url: image,
      },
    }]
    : [];
}

function selectImage(media: Json): string | null {
  const imageVersions = object(media.image_versions2) && Array.isArray(media.image_versions2.candidates)
    ? media.image_versions2.candidates.filter(object)
    : [];
  const first = imageVersions[0] ? string(imageVersions[0].url) : null;
  return first ?? string(media.display_url);
}

function entryObject(name: string, html: string): Json | null {
  const prefix = html.match(new RegExp(`\\["${name}",[^\\[]*?\\{`));
  if (!prefix || prefix.index === undefined) {
    return null;
  }
  const start = prefix.index + prefix[0].length - 1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < html.length; index += 1) {
    const ch = html[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}" && --depth === 0) {
      try {
        const parsed: unknown = JSON.parse(html.slice(start, index + 1));
        return object(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function queryNumber(name: string, html: string): number | null {
  const raw = html.match(new RegExp(`${name}=(\\d+)`))?.[1];
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function randomToken(length = 8): string {
  return crypto.getRandomValues(new Uint8Array(length)).reduce((value, byte) => value + (byte % 36).toString(36), "");
}

function decodeBase64UrlJson(segment: string): Json | null {
  try {
    const padded = segment.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(segment.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return object(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isVideoDownloadgramEntry(entryName: string | null, mediaUrl: string): boolean {
  if (entryName && /\.(?:mp4|mov|m4v|webm)(?:$|\?)/i.test(entryName)) {
    return true;
  }
  try {
    return /\.(?:mp4|mov|m4v|webm)$/i.test(new URL(mediaUrl).pathname);
  } catch {
    return false;
  }
}

function parseDownloadgramItems(html: string, code: string): MediaItem[] {
  const matches = html.matchAll(
    /href=(?:\\x22|")(?:https:\/\/cdn\.downloadgram\.org\/\?token=)([^\\"']+)(?:\\x22|")/g,
  );
  const seen = new Set<string>();
  const resolved: Array<{ name: string | null; url: string }> = [];
  for (const match of matches) {
    const payloadSegment = match[1].split(".")[1];
    const payload = payloadSegment ? decodeBase64UrlJson(payloadSegment) : null;
    const directUrl = payload ? string(payload.url) : null;
    if (!directUrl || !isHttpUrl(directUrl) || seen.has(directUrl)) {
      continue;
    }
    seen.add(directUrl);
    resolved.push({ name: payload ? string(payload.filename) : null, url: directUrl });
  }
  const userAgent = browserUserAgent();
  return resolved.map((entry, index) => {
    const suffix = resolved.length > 1 ? `_${index + 1}` : "";
    const isVideo = isVideoDownloadgramEntry(entry.name, entry.url);
    return {
      filename: filename(`instagram_${code}${suffix}.${isVideo ? "mp4" : "jpg"}`),
      headers: { "user-agent": userAgent },
      id: code,
      kind: isVideo ? "video" : "image",
      mime: isVideo ? "video/mp4" : "image/jpeg",
      platform: "instagram",
      url: entry.url,
    };
  });
}

function metaContent(html: string, property: string): string | undefined {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const raw = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["']`, "i"))?.[1]
    ?? html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"))?.[1];
  return raw ? decodeHtml(raw).trim() || undefined : undefined;
}

function instagramOgMetadata(html: string): PostMetadata | undefined {
  const ogUrl = metaContent(html, "og:url");
  const ogTitle = metaContent(html, "og:title");
  const ogDescription = metaContent(html, "og:description");
  const urlHandle = ogUrl?.match(/instagram\.com\/([^/?#]+)\/(?:p|reel|reels|tv)\//i)?.[1];
  const descHandle = ogDescription?.match(/^([A-Za-z0-9._]+)\s+on\s+/i)?.[1];
  const handle = urlHandle && !["p", "reel", "reels", "tv"].includes(urlHandle.toLowerCase()) ? urlHandle : descHandle;
  const name = ogTitle?.match(/^(.+?)\s+on Instagram\b/i)?.[1]?.trim();
  const text = (ogDescription?.match(/:\s*"([\s\S]+)"\.?\s*$/)?.[1]
    ?? ogTitle?.match(/on Instagram:\s*"([\s\S]+)"\.?\s*$/i)?.[1])?.trim() || undefined;
  if (!handle && !name && !text) return undefined;
  return {
    text,
    author: handle || name ? { handle, name } : undefined,
  };
}

async function fetchInstagramOg(net: Net, url: string): Promise<PostMetadata | undefined> {
  try {
    const response = await net(url, { headers: { "user-agent": "TelegramBot (like TwitterBot)" } }, 1);
    if (!response.ok) return undefined;
    return instagramOgMetadata(await response.text());
  } catch {
    return undefined;
  }
}

async function downloadgramFallback(net: Net, url: string, code: string): Promise<PostfetchResult | null> {
  const [items, metadata] = await Promise.all([
    net("https://api.downloadgram.org/media", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://downloadgram.org",
        referer: "https://downloadgram.org/",
        "user-agent": browserUserAgent(),
      },
      body: new URLSearchParams({ url, lang: "en" }),
    }, 2)
      .then(async (response) => response.ok ? parseDownloadgramItems(await response.text(), code) : [])
      .catch(() => []),
    fetchInstagramOg(net, url),
  ]);
  if (items.length === 0) return null;
  return {
    archiveFilename: filename(`instagram_${code}.zip`),
    comments: [],
    id: code,
    items,
    metadata,
    platform: "instagram",
  };
}
