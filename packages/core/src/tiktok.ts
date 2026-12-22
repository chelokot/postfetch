import {
  asUrl,
  bool,
  cookieHeader,
  count,
  filename,
  hostMatches,
  isHttpUrl,
  isoFromEpochSeconds,
  number,
  object,
  PostfetchError,
  string,
  type PostComment,
  type PostMetadata,
  type TiktokExtra,
  type ResolveContext,
  type Json,
  type Net,
  type PostfetchResult,
  type MediaItem,
} from "./internal";
import {
  browserUserAgent,
  firefoxNavigationHeaders,
  navigationHeaders,
} from "./fingerprint";

const marker = '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">';
const pageAttemptCount = 12;

export async function resolveTiktok(input: ResolveContext): Promise<PostfetchResult> {
  const pageUrl = await followShortlink(input.net, browserUserAgent(), input.url);
  const id = videoId(pageUrl);
  if (!id) {
    throw new Error("TikTok video id not found");
  }
  const fallbackUser = username(pageUrl) ?? "i";
  let page: { item: Json; cookie: string | null; userAgent: string };
  try {
    page = await videoPage(input.net, id, asUrl(pageUrl).pathname.includes("/photo/"));
  } catch (error) {
    if (error instanceof FallbackableDetailError) {
      const fallback = await restrictedFallback(input.net, id, input.url, fallbackUser);
      if (fallback) return fallback;
      throw error.fallbackError;
    }
    throw error;
  }
  const user = author(page.item) ?? fallbackUser;
  const headers: Record<string, string> = {
    referer: `https://www.tiktok.com/@${encodeURIComponent(user)}/video/${encodeURIComponent(id)}`,
    "user-agent": page.userAgent,
  };
  if (page.cookie) {
    headers.cookie = page.cookie;
  }
  const items = mediaItems(page.item, user, id, headers);
  if (items.length === 0) {
    // TikTok returns a successful hydration response with an empty video for
    // sensitive-content posts that anonymous viewers must log in to open.
    if (page.item.isContentClassified === true) {
      const fallback = await restrictedFallback(input.net, id, input.url, user);
      if (fallback) return fallback;
      throw new PostfetchError(401, "TikTok post requires login to open classified content", "loginRequired");
    }
    throw new Error("TikTok media not found");
  }
  const comments = await tiktokComments(input.net, id, user, headers, input.comments);
  return { archiveFilename: filename(`tiktok_${user}_${id}.zip`), comments, id, items, metadata: tiktokMetadata(page.item), platform: "tiktok" };
}

async function videoPage(
  net: Net,
  id: string,
  photo: boolean,
): Promise<{ item: Json; cookie: string | null; userAgent: string }> {
  for (let attempt = 0; attempt < pageAttemptCount; attempt += 1) {
    const baseHeaders = attempt % 2 === 0 ? navigationHeaders() : firefoxNavigationHeaders();
    const userAgent = baseHeaders["user-agent"];
    const headers = {
      ...baseHeaders,
      referer: "https://www.tiktok.com/",
      "sec-fetch-site": "same-origin",
    };
    try {
      return { ...(await fetchVideoPage(net, id, headers)), userAgent };
    } catch (error) {
      if (!recoverablePageError(error)) {
        throw error;
      }
    }
  }

  if (!photo) {
    throw new Error("TikTok hydration not found");
  }
  const baseHeaders = navigationHeaders();
  const userAgent = baseHeaders["user-agent"];
  const headers = {
    ...baseHeaders,
    referer: "https://www.tiktok.com/",
    "sec-fetch-site": "same-origin",
  };
  return { ...(await fetchEmbedPage(net, id, headers)), userAgent };
}

export function tiktokMetadata(item: Json): PostMetadata & { extra?: TiktokExtra } {
  const user = object(item.author) ? item.author : null;
  const stats = object(item.stats) ? item.stats : null;
  const music = object(item.music) ? item.music : null;
  const video = object(item.video) ? item.video : null;
  return {
    text: string(item.desc) ?? undefined,
    author: user
      ? {
          handle: string(user.uniqueId) ?? undefined,
          name: string(user.nickname) ?? undefined,
          verified: bool(user.verified),
        }
      : undefined,
    createdAt: isoFromEpochSeconds(item.createTime),
    likeCount: stats ? count(stats.diggCount) : undefined,
    commentCount: stats ? count(stats.commentCount) : undefined,
    shareCount: stats ? count(stats.shareCount) : undefined,
    viewCount: stats ? count(stats.playCount) : undefined,
    extra: {
      saveCount: stats ? count(stats.collectCount) : undefined,
      musicTitle: music ? string(music.title) ?? undefined : undefined,
      musicAuthor: music ? string(music.authorName) ?? undefined : undefined,
      region: string(item.locationCreated) ?? undefined,
      durationSeconds: video ? count(video.duration) : undefined,
    },
  };
}

async function fetchVideoPage(
  net: Net,
  id: string,
  headers: Record<string, string>,
): Promise<{ item: Json; cookie: string | null }> {
  const page = await net(`https://www.tiktok.com/@i/video/${id}`, {
    headers,
  }, 1);
  return { cookie: cookieHeader(page.headers), item: itemStruct(await page.text()) };
}

async function fetchEmbedPage(
  net: Net,
  id: string,
  headers: Record<string, string>,
): Promise<{ item: Json; cookie: string | null }> {
  const page = await net(`https://www.tiktok.com/embed/v2/${id}`, {
    headers,
  });
  return { cookie: cookieHeader(page.headers), item: embedItemStruct(await page.text(), id) };
}

export function isShortlinkHost(hostname: string): boolean {
  return hostname === "vm.tiktok.com" || hostname === "vt.tiktok.com";
}

function isShortlinkUrl(url: URL): boolean {
  return isShortlinkHost(url.hostname) || /^\/t\/[A-Za-z0-9_-]+\/?$/.test(url.pathname);
}

async function followShortlink(net: Net, userAgent: string, input: string): Promise<string> {
  const url = asUrl(input);
  if (!isShortlinkUrl(url)) {
    return input;
  }
  const response = await net(input, { headers: { "user-agent": userAgent }, redirect: "manual" }, 1);
  const location = response.headers.get("location");
  if (location) {
    await response.body?.cancel().catch(() => {});
    const resolved = new URL(location, input);
    if (!hostMatches(resolved.hostname, "tiktok.com")) {
      throw new PostfetchError(400, "TikTok shortlink redirected off TikTok");
    }
    return resolved.href;
  }
  const html = await response.text();
  const href = html.match(/<a href="(https:\/\/[^"]+)"/)?.[1];
  if (!href) return input;
  const resolved = new URL(href.split("?")[0]);
  return hostMatches(resolved.hostname, "tiktok.com") ? resolved.href : input;
}

function videoId(input: string): string | null {
  // Photo (slideshow) posts share the video id namespace under /photo/<id>.
  return asUrl(input).pathname.match(/(?:video|photo)\/(\d+)/)?.[1] ?? null;
}

class FallbackableDetailError extends Error {
  constructor(readonly fallbackError: PostfetchError) {
    super(fallbackError.message);
  }
}

function videoDetailError(detail: Json | null): Error {
  const statusCode = detail ? number(detail.statusCode) : null;
  const statusMsg = detail ? string(detail.statusMsg) : null;
  if (statusCode === 10231 || statusMsg === "cross_border_violation") {
    return new FallbackableDetailError(
      new PostfetchError(451, "TikTok post is unavailable in this region (10231)", "unavailable"),
    );
  }
  if (statusCode === 10204) {
    return new FallbackableDetailError(
      new PostfetchError(404, "TikTok post not found (10204)", "notFound"),
    );
  }
  if (statusCode === 10216 || statusCode === 10222) {
    return new PostfetchError(403, `TikTok post is private (${statusCode})`, "private");
  }
  if (statusCode === 10221) {
    return new PostfetchError(404, "TikTok post not found (10221)", "notFound");
  }
  if (statusCode === 10217) {
    return new PostfetchError(404, "TikTok post unavailable (10217)", "unavailable");
  }
  return new Error("TikTok itemStruct not found");
}

function itemStruct(html: string): Json {
  if (html.includes("SlardarWAF") || html.includes("_wafchallengeid")) {
    throw new Error("TikTok WAF challenge");
  }
  const start = html.indexOf(marker);
  const end = start === -1 ? -1 : html.indexOf("</script>", start + marker.length);
  if (start === -1 || end === -1) {
    throw new Error("TikTok hydration not found");
  }
  const parsed: unknown = JSON.parse(html.slice(start + marker.length, end));
  const scope = object(parsed) && object(parsed.__DEFAULT_SCOPE__) ? parsed.__DEFAULT_SCOPE__ : null;
  const detail = scope && object(scope["webapp.video-detail"]) ? scope["webapp.video-detail"] : null;
  const info = detail && object(detail.itemInfo) ? detail.itemInfo : null;
  const item = info && object(info.itemStruct) ? info.itemStruct : null;
  if (!item) {
    throw videoDetailError(detail);
  }
  return item;
}

function embedItemStruct(html: string, id: string): Json {
  const raw = html.match(/<script\b[^>]*\bid=["']__FRONTITY_CONNECT_STATE__["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
  if (!raw) {
    throw new Error("TikTok embed state not found");
  }
  const parsed: unknown = JSON.parse(raw);
  const source = object(parsed) && object(parsed.source) ? parsed.source : null;
  const data = source && object(source.data) ? source.data : null;
  const rawRoute = data ? data[`/embed/v2/${id}`] : null;
  const route = object(rawRoute) ? rawRoute : null;
  const videoData = route && object(route.videoData) ? route.videoData : null;
  const item = videoData && object(videoData.itemInfos) ? videoData.itemInfos : null;
  if (!videoData || !item) {
    throw new Error("TikTok embed item not found");
  }

  const authorInfo = object(videoData.authorInfos) ? videoData.authorInfos : {};
  const musicInfo = object(videoData.musicInfos) ? videoData.musicInfos : {};
  const video = object(item.video) ? item.video : {};
  const videoMeta = object(video.videoMeta) ? video.videoMeta : {};
  const imagePost = object(videoData.imagePostInfo) ? videoData.imagePostInfo : null;
  const displayImages = imagePost && Array.isArray(imagePost.displayImages) ? imagePost.displayImages.filter(object) : [];
  if (displayImages.length === 0) {
    throw new Error("TikTok video hydration not found");
  }

  return {
    ...item,
    author: {
      nickname: string(authorInfo.nickName),
      uniqueId: string(authorInfo.uniqueId),
      verified: bool(authorInfo.verified),
    },
    desc: string(item.text),
    imagePost: {
      images: displayImages.map((image) => ({
        imageURL: {
          urlList: Array.isArray(image.urlList) ? image.urlList.map(string).filter((url): url is string => Boolean(url)) : [],
        },
      })),
    },
    music: {
      authorName: string(musicInfo.authorName),
      playUrl: firstString(musicInfo.playUrl),
      title: string(musicInfo.musicName),
    },
    stats: {
      commentCount: item.commentCount,
      diggCount: item.diggCount,
      playCount: item.playCount,
      shareCount: item.shareCount,
    },
    video: {
      duration: videoMeta.duration,
    },
  };
}

function recoverablePageError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return message === "TikTok WAF challenge" || message === "TikTok hydration not found";
}

function firstString(value: unknown): string | null {
  return Array.isArray(value)
    ? value.map(string).find((candidate): candidate is string => candidate !== null) ?? null
    : string(value);
}

function downloadUrl(item: Json): string | null {
  const video = object(item.video) ? item.video : null;
  return video ? string(video.playAddr) ?? string(video.downloadAddr) : null;
}

function mediaItems(item: Json, user: string, id: string, headers: HeadersInit): MediaItem[] {
  const images = imageItems(item, user, id, headers);
  if (images.length > 0) {
    const audio = audioItem(item, user, id, headers);
    return audio ? [...images, audio] : images;
  }
  const url = downloadUrl(item);
  return url
    ? [{
      filename: filename(`tiktok_${user}_${id}.mp4`),
      headers,
      id,
      kind: "video",
      mime: "video/mp4",
      platform: "tiktok",
      url,
    }]
    : [];
}

function imageItems(item: Json, user: string, id: string, headers: HeadersInit): MediaItem[] {
  const imagePost = object(item.imagePost) ? item.imagePost : null;
  const images = imagePost && Array.isArray(imagePost.images) ? imagePost.images.filter(object) : [];
  return images.flatMap((image, index) => {
    const imageUrl = object(image.imageURL) ? image.imageURL : null;
    const list = imageUrl && Array.isArray(imageUrl.urlList) ? imageUrl.urlList : [];
    const url = list.map(string).find((candidate): candidate is string => Boolean(candidate)) ?? null;
    return url
      ? [{
        filename: filename(`tiktok_${user}_${id}_${index + 1}.jpg`),
        headers,
        id,
        kind: "image" as const,
        mime: "image/jpeg",
        platform: "tiktok" as const,
        url,
      }]
      : [];
  });
}

function audioItem(item: Json, user: string, id: string, headers: HeadersInit): MediaItem | null {
  const video = object(item.video) ? item.video : null;
  const music = object(item.music) ? item.music : null;
  const url = video ? string(video.playAddr) : null;
  const fallback = music ? string(music.playUrl) : null;
  const selected = url ?? fallback;
  if (!selected) {
    return null;
  }
  const extension = selected.includes("mime_type=audio_mpeg") ? "mp3" : "m4a";
  return {
    filename: filename(`tiktok_${user}_${id}_audio.${extension}`),
    headers,
    id,
    kind: "audio",
    mime: extension === "mp3" ? "audio/mpeg" : "audio/mp4",
    platform: "tiktok",
    url: selected,
  };
}

function author(item: Json): string | null {
  const user = object(item.author) ? item.author : null;
  return user ? string(user.uniqueId) : null;
}

function username(input: string): string | null {
  return asUrl(input).pathname.match(/@([^/]+)/)?.[1] ?? null;
}

const tiktokMobileUserAgent =
  "com.zhiliaoapp.musically/2023009040 (Linux; U; Android 9; en_US; ASUS_Z01QD; Build/PI;tt-ok/3.12.13.1)";

function firstHttpString(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  for (const candidate of value) {
    const text = string(candidate);
    if (text && /^https?:\/\//i.test(text)) return text;
  }
  return null;
}

function normalizeMobileAweme(aweme: Json): Json {
  const authorObj = object(aweme.author) ? aweme.author : null;
  const stats = object(aweme.statistics) ? aweme.statistics : null;
  const music = object(aweme.music) ? aweme.music : null;
  const musicPlay = music && object(music.play_url) ? music.play_url : null;
  const video = object(aweme.video) ? aweme.video : null;
  const playAddr = video && object(video.play_addr) ? video.play_addr : null;
  const imagePost = object(aweme.image_post_info) ? aweme.image_post_info : null;
  const rawImages = imagePost && Array.isArray(imagePost.images) ? imagePost.images.filter(object) : [];
  return {
    author: authorObj
      ? {
          uniqueId: string(authorObj.unique_id),
          nickname: string(authorObj.nickname),
          verified: bool(authorObj.custom_verify ? true : undefined),
        }
      : undefined,
    createTime: aweme.create_time,
    desc: string(aweme.desc),
    imagePost: rawImages.length > 0
      ? {
          images: rawImages.map((image) => {
            const display = object(image.display_image) ? image.display_image : null;
            const url = display ? firstHttpString(display.url_list) : null;
            return { imageURL: { urlList: url ? [url] : [] } };
          }),
        }
      : undefined,
    locationCreated: string(aweme.region),
    music: music
      ? {
          authorName: string(music.author),
          playUrl: musicPlay ? firstHttpString(musicPlay.url_list) : null,
          title: string(music.title),
        }
      : undefined,
    stats: stats
      ? {
          collectCount: stats.collect_count,
          commentCount: stats.comment_count,
          diggCount: stats.digg_count,
          playCount: stats.play_count,
          shareCount: stats.share_count,
        }
      : undefined,
    video: {
      duration: video ? count(video.duration) : undefined,
      playAddr: playAddr ? firstHttpString(playAddr.url_list) : null,
    },
  };
}

function normalizeTikwmData(data: Json): Json {
  const authorObj = object(data.author) ? data.author : null;
  const musicInfo = object(data.music_info) ? data.music_info : null;
  const images = Array.isArray(data.images)
    ? data.images.map(string).filter((url): url is string => Boolean(url && /^https?:\/\//i.test(url)))
    : [];
  const play = string(data.play);
  const musicUrl = string(data.music);
  return {
    author: authorObj
      ? {
          uniqueId: string(authorObj.unique_id),
          nickname: string(authorObj.nickname),
        }
      : undefined,
    createTime: data.create_time,
    desc: string(data.title),
    imagePost: images.length > 0
      ? { images: images.map((url) => ({ imageURL: { urlList: [url] } })) }
      : undefined,
    locationCreated: string(data.region),
    music: {
      authorName: musicInfo ? string(musicInfo.author) : null,
      playUrl: musicUrl && /^https?:\/\//i.test(musicUrl) ? musicUrl : null,
      title: musicInfo ? string(musicInfo.title) : null,
    },
    stats: {
      collectCount: data.collect_count,
      commentCount: data.comment_count,
      diggCount: data.digg_count,
      playCount: data.play_count,
      shareCount: data.share_count,
    },
    video: {
      duration: data.duration,
      playAddr: play && /^https?:\/\//i.test(play) ? play : null,
    },
  };
}

async function mobileFeedFallback(net: Net, id: string, fallbackUser: string): Promise<PostfetchResult | null> {
  const endpoint =
    `https://api22-normal-c-alisg.tiktokv.com/aweme/v1/feed/?aweme_id=${encodeURIComponent(id)}` +
    "&iid=7318518857994389254&device_id=7318517321748022790&channel=googleplay" +
    "&app_name=musical_ly&version_code=300904&device_platform=android" +
    "&device_type=ASUS_Z01QD&os_version=9";
  const response = await net(endpoint, { headers: { "user-agent": tiktokMobileUserAgent } }, 1).catch(() => null);
  if (!response?.ok) return null;
  const payload: unknown = await response.json().catch(() => null);
  const list = object(payload) && Array.isArray(payload.aweme_list) ? payload.aweme_list.filter(object) : [];
  const aweme = list.find((entry) => string(entry.aweme_id) === id);
  if (!aweme) return null;
  const item = normalizeMobileAweme(aweme);
  const user = author(item) ?? fallbackUser;
  const items = mediaItems(item, user, id, { "user-agent": tiktokMobileUserAgent });
  if (items.length === 0) return null;
  return {
    archiveFilename: filename(`tiktok_${user}_${id}.zip`),
    comments: [],
    id,
    items,
    metadata: tiktokMetadata(item),
    platform: "tiktok",
  };
}

async function tikwmFallback(net: Net, url: string, fallbackId: string, fallbackUser: string): Promise<PostfetchResult | null> {
  const userAgent = browserUserAgent();
  const response = await net(
    `https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`,
    { headers: { "user-agent": userAgent } },
    1,
  ).catch(() => null);
  if (!response?.ok) return null;
  const payload: unknown = await response.json().catch(() => null);
  if (!object(payload) || payload.code !== 0 || !object(payload.data)) return null;
  const id = string(payload.data.id) ?? fallbackId;
  const item = normalizeTikwmData(payload.data);
  const user = author(item) ?? fallbackUser;
  const items = mediaItems(item, user, id, { "user-agent": userAgent });
  if (items.length === 0) return null;
  return {
    archiveFilename: filename(`tiktok_${user}_${id}.zip`),
    comments: [],
    id,
    items,
    metadata: tiktokMetadata(item),
    platform: "tiktok",
  };
}

async function restrictedFallback(
  net: Net,
  id: string,
  url: string,
  fallbackUser: string,
): Promise<PostfetchResult | null> {
  return await mobileFeedFallback(net, id, fallbackUser)
    ?? await tikwmFallback(net, url, id, fallbackUser);
}

async function tiktokComments(
  net: Net,
  id: string,
  postAuthor: string,
  headers: Record<string, string>,
  limit: number | undefined,
): Promise<PostComment[]> {
  if (!limit || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const cap = Math.min(limit, 50);
  const endpoints: Array<{ headers: Record<string, string>; url: string }> = [
    {
      headers,
      url: `https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=${encodeURIComponent(id)}&count=${cap}&cursor=0`,
    },
    {
      headers: { "user-agent": tiktokMobileUserAgent },
      url: `https://api22-normal-c-alisg.tiktokv.com/aweme/v1/comment/list/?aweme_id=${encodeURIComponent(id)}&count=${cap}&cursor=0`,
    },
  ];
  for (const endpoint of endpoints) {
    try {
      const response = await net(endpoint.url, { headers: endpoint.headers }, 1);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      const payload: unknown = await response.json().catch(() => null);
      const raw = object(payload) && Array.isArray(payload.comments) ? payload.comments.filter(object) : [];
      if (raw.length === 0) continue;
      const authorLower = postAuthor.toLowerCase();
      const byAuthor: PostComment[] = [];
      const others: PostComment[] = [];
      const seen = new Set<string>();
      for (const entry of raw) {
        const cid = string(entry.cid);
        const text = string(entry.text);
        if (!cid || !text || seen.has(cid)) continue;
        seen.add(cid);
        const user = object(entry.user) ? entry.user : null;
        const handle = user ? string(user.unique_id) : null;
        const avatarThumb = user && object(user.avatar_thumb) ? firstHttpString(user.avatar_thumb.url_list) : null;
        const rawAvatar = avatarThumb ?? (user ? string(user.avatar_thumb) : null);
        const avatar = rawAvatar && isHttpUrl(rawAvatar) ? rawAvatar : undefined;
        const comment: PostComment = {
          id: cid,
          url: `https://www.tiktok.com/@${encodeURIComponent(postAuthor)}/video/${encodeURIComponent(id)}`,
          items: [],
          metadata: {
            text,
            author: user
              ? {
                  handle: handle ?? undefined,
                  name: string(user.nickname) ?? undefined,
                  ...(avatar ? { avatar } : {}),
                }
              : undefined,
            createdAt: isoFromEpochSeconds(entry.create_time),
            likeCount: count(entry.digg_count),
          },
        };
        if (handle && handle.toLowerCase() === authorLower) {
          byAuthor.push(comment);
        } else {
          others.push(comment);
        }
      }
      if (byAuthor.length > 0 || others.length > 0) {
        return [...byAuthor, ...others].slice(0, limit);
      }
    } catch {
      // Optional comments lookup must not fail the video resolve.
    }
  }
  return [];
}
