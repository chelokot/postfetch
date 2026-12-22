import {
  asUrl,
  bool,
  count,
  filename,
  isHttpUrl,
  isoFromDateString,
  number,
  object,
  PostfetchError,
  selectSizedGroups,
  string,
  type PostComment,
  type PostMetadata,
  type PostfetchReason,
  type YoutubeExtra,
  type ResolveContext,
  type Json,
  type Net,
  type PostfetchResult,
  type MediaItem,
  type MediaClip,
} from "./internal";
import { cachePlaylistText, parseMaster } from "./hls";

const iosProducerClient = {
  clientName: "IOS_PRODUCER",
  clientVersion: "0.147.945",
  deviceMake: "Apple",
  deviceModel: "iPhone16,2",
  userAgent: "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
  osName: "iPhone",
  osVersion: "18.3.2.22D82",
};

const visionOsClient = {
  clientName: "VISIONOS",
  clientVersion: "1.02",
  deviceMake: "Apple",
  deviceModel: "RealityDevice17,1",
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  osName: "visionOS",
  osVersion: "26.5.23O471",
};

export async function resolveYoutube(input: ResolveContext): Promise<PostfetchResult> {
  const id = youtubeVideoId(input.url);
  if (!id) {
    throw new Error("YouTube video id not found");
  }
  try {
    const headers = { "user-agent": iosProducerClient.userAgent };
    const payload = await youtubePlayer(input.net, {
      videoId: id,
      contentCheckOk: true,
      racyCheckOk: true,
      context: { client: { ...iosProducerClient, hl: "en", gl: "US" } },
    }, {
      ...headers,
      "content-type": "application/json",
      "x-youtube-client-name": "92",
      "x-youtube-client-version": iosProducerClient.clientVersion,
    });
    const sizing = clipSizing(input, lengthSeconds(payload));
    const streams = await selectStreams(input.net, payload, input.preferredWidth, headers, id, sizing.tryMaxBytes, sizing.clip);
    if (!streams) {
      throw new Error("YouTube mp4 stream not found");
    }
    // A successful player response can still contain CDN URLs that return 403.
    // Check the actual GET and cancel its body: HEAD/Range probes can succeed
    // even when YouTube rejects the full download.
    const [, comments] = await Promise.all([
      Promise.all([streams.video, streams.audio].filter((url): url is string => url !== null).map((url) => probeStream(input.net, url, headers))),
      youtubeComments(input.net, id, input.comments),
    ]);
    return youtubeResult(id, payload, streams, headers, sizing.clip, comments);
  } catch (primaryError) {
    try {
      return await resolveVisionOs(input, id);
    } catch (fallbackError) {
      const message = (error: unknown) => error instanceof Error ? error.message : String(error);
      const combined = `YouTube resolution failed: ${message(primaryError)}; visionOS HLS: ${message(fallbackError)}`;
      const failure = youtubeFailure(primaryError, fallbackError);
      if (failure) {
        throw new PostfetchError(failure.status, combined, failure.reason);
      }
      throw new Error(combined, { cause: fallbackError });
    }
  }
}

function youtubeFailure(primary: unknown, fallback: unknown): { status: number; reason: PostfetchReason } | null {
  const text = [primary, fallback]
    .map((error) => error instanceof Error ? error.message : String(error))
    .join(" ");
  if (/sign in to confirm your age|age-?restricted/i.test(text)) {
    return { status: 403, reason: "ageRestricted" };
  }
  if (/this video is private/i.test(text)) {
    return { status: 403, reason: "private" };
  }
  if (/video has been removed|no longer available/i.test(text)) {
    return { status: 404, reason: "deleted" };
  }
  if (/this video is unavailable|video unavailable/i.test(text)) {
    return { status: 404, reason: "notFound" };
  }
  return null;
}

async function youtubePlayer(net: Net, body: Json, headers: HeadersInit): Promise<unknown> {
  const response = await net("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    body: JSON.stringify(body), headers, method: "POST",
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`YouTube player failed: ${response.status}`);
  }
  const payload = await response.json();
  const status = object(payload) && object(payload.playabilityStatus) ? string(payload.playabilityStatus.status) : null;
  if (status !== "OK") {
    const reason = object(payload) && object(payload.playabilityStatus) ? string(payload.playabilityStatus.reason) : null;
    throw new Error(reason ?? "YouTube video unavailable");
  }
  return payload;
}

function youtubeResult(
  id: string,
  payload: unknown,
  streams: { video: string; audio: string | null; hls?: boolean },
  headers: HeadersInit,
  clip: MediaClip | undefined,
  comments: PostComment[] = [],
): PostfetchResult {
  const title = object(payload) && object(payload.videoDetails) ? string(payload.videoDetails.title) : null;
  const media: MediaItem = {
    filename: filename(`youtube_${title ?? id}_${id}.mp4`),
    headers,
    id,
    kind: "video",
    mime: "video/mp4",
    platform: "youtube",
    url: streams.video,
    ...(streams.hls ? { hls: true } : {}),
    ...(streams.audio ? { audio: { headers, url: streams.audio } } : {}),
    ...(clip ? { clip } : {}),
  };
  return { archiveFilename: filename(`youtube_${id}.zip`), comments, id, items: [media], metadata: youtubeMetadata(payload), platform: "youtube" };
}

// A requested window is clamped to the video, and the byte cap is scaled to the
// whole-video size whose proportional share fits it, so renditions are ranked
// by what the clip will weigh rather than what the full video would.
function clipSizing(input: ResolveContext, duration: number | undefined): { clip: MediaClip | undefined; tryMaxBytes: number | undefined } {
  if (!input.clip || !duration) {
    return { clip: input.clip, tryMaxBytes: input.tryMaxBytes };
  }
  const start = Math.min(input.clip.start, duration);
  const end = input.clip.duration === undefined ? duration : Math.min(start + input.clip.duration, duration);
  if (end <= start) {
    return { clip: undefined, tryMaxBytes: input.tryMaxBytes };
  }
  const clip = { start, duration: end - start };
  return {
    clip,
    tryMaxBytes: input.tryMaxBytes === undefined ? undefined : Math.floor(input.tryMaxBytes * duration / clip.duration),
  };
}

async function probeStream(net: Net, url: string, headers: HeadersInit): Promise<void> {
  const response = await net(url, { headers }, 1);
  await response.body?.cancel();
  if (!response.ok) {
    throw new Error(`YouTube stream failed: ${response.status}`);
  }
}

async function resolveVisionOs(input: ResolveContext, id: string): Promise<PostfetchResult> {
  const headers = { "user-agent": visionOsClient.userAgent };
  const payload = await youtubePlayer(input.net, {
    videoId: id,
    contentCheckOk: true,
    racyCheckOk: true,
    context: { client: { ...visionOsClient, hl: "en", gl: "US" } },
  }, {
    ...headers,
    "content-type": "application/json",
    "x-youtube-client-name": "101",
    "x-youtube-client-version": visionOsClient.clientVersion,
  });
  const streaming = object(payload) && object(payload.streamingData) ? payload.streamingData : null;
  const manifestUrl = streaming ? string(streaming.hlsManifestUrl) : null;
  if (!manifestUrl) {
    throw new Error("YouTube HLS manifest not found");
  }
  const response = await input.net(manifestUrl, { headers });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`YouTube HLS manifest failed: ${response.status}`);
  }
  const master = parseMaster(await response.text(), manifestUrl, { preferOriginalAudio: true });
  // YouTube's AVC HLS variants use MPEG-TS. VP9/AV1 variants use fMP4 and
  // work with the bundled box-level merger. Require the paired AAC-LC track.
  const eligible = master.variants.filter((variant) =>
    /(?:^|,)(?:vp09|av01)\./i.test(variant.codecs ?? "") &&
    /(?:^|,)mp4a\.40\.2(?:,|$)/i.test(variant.codecs ?? "") &&
    variant.audioGroup && master.audio[variant.audioGroup]
  );
  const byPreference = (left: typeof eligible[number], right: typeof eligible[number]) =>
    Math.abs(left.width - input.preferredWidth) - Math.abs(right.width - input.preferredWidth) || right.bandwidth - left.bandwidth;
  const durationSeconds = lengthSeconds(payload);
  const sizing = clipSizing(input, durationSeconds);
  let variants = [...eligible].sort(byPreference);
  if (sizing.tryMaxBytes !== undefined && durationSeconds !== undefined && durationSeconds > 0 && eligible.length > 0) {
    const fitting = eligible.filter((variant) => variant.bandwidth > 0 && (variant.bandwidth * durationSeconds) / 8 <= sizing.tryMaxBytes!);
    variants = fitting.length > 0
      ? fitting.sort(byPreference)
      : [...eligible].sort((left, right) => left.bandwidth - right.bandwidth || left.width - right.width);
  }
  const variant = variants[0];
  if (!variant?.audioGroup) {
    throw new Error("YouTube fragmented MP4 HLS video with AAC audio not found");
  }
  const playlist = await input.net(variant.url, { headers });
  if (!playlist.ok) {
    await playlist.body?.cancel().catch(() => {});
    throw new Error(`YouTube HLS playlist failed: ${playlist.status}`);
  }
  const playlistText = await playlist.text();
  if (!playlistText.includes("#EXT-X-MAP:")) {
    throw new Error("YouTube HLS video is not fragmented MP4");
  }
  cachePlaylistText(input.fetch, variant.url, playlistText);
  const comments = await youtubeComments(input.net, id, input.comments);
  return youtubeResult(id, payload, { video: variant.url, audio: master.audio[variant.audioGroup], hls: true }, headers, sizing.clip, comments);
}

const webCommentsClient = {
  clientName: "WEB",
  clientVersion: "2.20250101.00.00",
  hl: "en",
  gl: "US",
};

async function youtubeComments(net: Net, videoId: string, limit: number | undefined): Promise<PostComment[]> {
  if (!limit || !Number.isSafeInteger(limit) || limit <= 0) return [];
  try {
    const headers = { "content-type": "application/json", "user-agent": visionOsClient.userAgent };
    const nextResp = await net("https://www.youtube.com/youtubei/v1/next?prettyPrint=false", {
      method: "POST",
      headers,
      body: JSON.stringify({ videoId, context: { client: webCommentsClient } }),
    }, 1);
    if (!nextResp.ok) {
      await nextResp.body?.cancel().catch(() => {});
      return [];
    }
    const nextPayload: unknown = await nextResp.json().catch(() => null);
    const token = extractCommentContinuation(nextPayload);
    if (!token) return [];

    const pageResp = await net("https://www.youtube.com/youtubei/v1/next?prettyPrint=false", {
      method: "POST",
      headers,
      body: JSON.stringify({ continuation: token, context: { client: webCommentsClient } }),
    }, 1);
    if (!pageResp.ok) {
      await pageResp.body?.cancel().catch(() => {});
      return [];
    }
    const pagePayload: unknown = await pageResp.json().catch(() => null);
    return parseYoutubeComments(pagePayload, videoId, limit);
  } catch {
    return [];
  }
}

function extractCommentContinuation(payload: unknown): string | null {
  if (!object(payload) || !Array.isArray(payload.engagementPanels)) return null;
  for (const panel of payload.engagementPanels) {
    const renderer = object(panel) && object(panel.engagementPanelSectionListRenderer)
      ? panel.engagementPanelSectionListRenderer
      : null;
    if (!renderer || renderer.panelIdentifier !== "engagement-panel-comments-section") continue;
    const content = object(renderer.content) && object(renderer.content.sectionListRenderer)
      ? renderer.content.sectionListRenderer
      : null;
    const sections = content && Array.isArray(content.contents) ? content.contents : [];
    for (const section of sections) {
      const items = object(section) && object(section.itemSectionRenderer) && Array.isArray(section.itemSectionRenderer.contents)
        ? section.itemSectionRenderer.contents
        : [];
      for (const item of items) {
        const cont = object(item) && object(item.continuationItemRenderer) ? item.continuationItemRenderer : null;
        const endpoint = cont && object(cont.continuationEndpoint) ? cont.continuationEndpoint : null;
        const cmd = endpoint && object(endpoint.continuationCommand) ? endpoint.continuationCommand : null;
        const token = cmd ? string(cmd.token) : null;
        if (token) return token;
      }
    }
  }
  return null;
}

function parseYoutubeComments(payload: unknown, videoId: string, limit: number): PostComment[] {
  const updates = object(payload) && object(payload.frameworkUpdates) ? payload.frameworkUpdates : null;
  const batch = updates && object(updates.entityBatchUpdate) ? updates.entityBatchUpdate : null;
  const mutations = batch && Array.isArray(batch.mutations) ? batch.mutations.filter(object) : [];
  const creatorComments: PostComment[] = [];
  const otherComments: PostComment[] = [];
  const seen = new Set<string>();

  for (const mutation of mutations) {
    const entity = object(mutation.payload) && object(mutation.payload.commentEntityPayload)
      ? mutation.payload.commentEntityPayload
      : null;
    if (!entity) continue;
    const props = object(entity.properties) ? entity.properties : null;
    const commentId = props ? string(props.commentId) : null;
    const content = props && object(props.content) ? string(props.content.content) : null;
    if (!commentId || !content || seen.has(commentId)) continue;
    seen.add(commentId);
    const author = object(entity.author) ? entity.author : null;
    const rawName = author ? string(author.displayName) : null;
    const handle = rawName?.startsWith("@") ? rawName.slice(1) : undefined;
    const rawAvatar = author ? string(author.avatarThumbnailUrl) : null;
    const avatar = rawAvatar && isHttpUrl(rawAvatar) ? rawAvatar : undefined;
    const toolbar = object(entity.toolbar) ? entity.toolbar : null;
    const likes = toolbar ? parseCompactCount(toolbar.likeCountNotliked ?? toolbar.likeCountA11y) : undefined;
    const comment: PostComment = {
      id: commentId,
      url: `https://www.youtube.com/watch?v=${videoId}&lc=${encodeURIComponent(commentId)}`,
      items: [],
      metadata: {
        text: content,
        author: rawName || avatar
          ? {
              ...(handle ? { handle } : {}),
              ...(rawName && rawName !== `@${handle}` ? { name: rawName } : {}),
              verified: author ? bool(author.isVerified) : undefined,
              ...(avatar ? { avatar } : {}),
            }
          : undefined,
        likeCount: likes,
      },
    };
    if (author?.isCreator === true) {
      creatorComments.push(comment);
    } else {
      otherComments.push(comment);
    }
  }
  return [...creatorComments, ...otherComments].slice(0, limit);
}

function parseCompactCount(value: unknown): number | undefined {
  const exact = count(value);
  if (exact !== undefined) return exact;
  if (typeof value !== "string") return undefined;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*([KMB])?$/i);
  if (!match) return undefined;
  const base = Number(match[1]);
  const suffix = match[2]?.toUpperCase();
  const mult = suffix === "K" ? 1_000 : suffix === "M" ? 1_000_000 : suffix === "B" ? 1_000_000_000 : 1;
  const total = Math.round(base * mult);
  return Number.isSafeInteger(total) && total >= 0 ? total : undefined;
}

function lengthSeconds(payload: unknown): number | undefined {
  return object(payload) && object(payload.videoDetails) ? count(payload.videoDetails.lengthSeconds) : undefined;
}

export function youtubeMetadata(payload: unknown): PostMetadata & { extra?: YoutubeExtra } {
  const details = object(payload) && object(payload.videoDetails) ? payload.videoDetails : null;
  const renderer =
    object(payload) && object(payload.microformat) && object(payload.microformat.playerMicroformatRenderer)
      ? payload.microformat.playerMicroformatRenderer
      : null;
  const author = details ? string(details.author) : null;
  const keywords =
    details && Array.isArray(details.keywords)
      ? details.keywords.filter((keyword): keyword is string => typeof keyword === "string")
      : [];
  return {
    title: details ? string(details.title) ?? undefined : undefined,
    text: details ? string(details.shortDescription) ?? undefined : undefined,
    author: author ? { name: author } : undefined,
    createdAt: renderer ? isoFromDateString(renderer.publishDate) : undefined,
    viewCount: details ? count(details.viewCount) : undefined,
    extra: {
      channelId: details ? string(details.channelId) ?? undefined : undefined,
      durationSeconds: details ? count(details.lengthSeconds) : undefined,
      keywords: keywords.length > 0 ? keywords : undefined,
    },
  };
}

// Adaptive H.264 video and AAC audio go up to 1080p with direct URLs; merging them
// beats the progressive formats (capped at 360-720p). The progressive single-file
// stream is the fallback when a separate-stream pair is unavailable.
async function selectStreams(
  net: Net,
  payload: unknown,
  preferredWidth: number,
  headers: HeadersInit,
  id: string,
  tryMaxBytes?: number,
  clip?: MediaClip,
): Promise<{ video: string; audio: string | null } | null> {
  const adaptive = adaptiveFormats(payload);
  const paired = bestSizedPair(adaptive, preferredWidth, tryMaxBytes);
  if (paired) {
    return paired;
  }
  const videos = orderedAdaptiveVideos(adaptive, preferredWidth);
  const audio = bestAudio(adaptive);
  if (videos.length > 0 && audio) {
    if (tryMaxBytes !== undefined && !clip && videos.length > 1) {
      const candidates = videos.map((video, index) => ({
        quality: video.width > 0 ? video.width : videos.length - index,
        item: {
          audio: { headers, url: audio },
          filename: filename(`youtube_${id}.mp4`),
          headers,
          id,
          kind: "video" as const,
          mime: "video/mp4",
          platform: "youtube" as const,
          url: video.url,
        },
      }));
      const [chosen] = await selectSizedGroups(net, [candidates], tryMaxBytes);
      return { video: chosen.url, audio };
    }
    return { video: videos[0].url, audio };
  }
  const progressive = selectFormat(payload);
  return progressive ? { video: progressive, audio: null } : null;
}

function orderedAdaptiveVideos(formats: Json[], preferredWidth: number): Array<{ url: string; width: number }> {
  const seen = new Set<string>();
  const entries: Array<{ url: string; width: number }> = [];
  for (const format of formats) {
    const mimeType = string(format.mimeType);
    const url = string(format.url);
    if (!url || seen.has(url) || mimeType?.startsWith("video/mp4") !== true || !mimeType.includes("avc1")) {
      continue;
    }
    seen.add(url);
    entries.push({ url, width: number(format.width) ?? 0 });
  }
  if (entries.length <= 1) return entries;
  const best = entries.reduce((current, candidate) =>
    Math.abs(candidate.width - preferredWidth) < Math.abs(current.width - preferredWidth) ? candidate : current,
  );
  const rest = entries
    .filter((entry) => entry.url !== best.url)
    .sort((left, right) => right.width - left.width);
  return [best, ...rest];
}

function bestSizedPair(formats: Json[], preferredWidth: number, tryMaxBytes?: number): { video: string; audio: string } | null {
  if (tryMaxBytes === undefined) return null;
  const videos = formats.filter((format) => {
    const mimeType = string(format.mimeType);
    return Boolean(string(format.url)) && mimeType?.startsWith("video/mp4") === true && mimeType.includes("avc1");
  });
  const audios = formats.filter((format) => Boolean(string(format.url)) && string(format.mimeType)?.startsWith("audio/mp4") === true);
  if (videos.length === 0 || audios.length === 0) return null;
  const maxAudioPref = Math.max(...audios.map(audioPreference));
  const preferredAudios = audios.filter((format) => audioPreference(format) === maxAudioPref);
  const pairs: Array<{ video: Json; audio: Json; bytes: number }> = [];
  for (const video of videos) {
    const videoBytes = count(video.contentLength);
    if (videoBytes === undefined) continue;
    for (const audio of preferredAudios) {
      const audioBytes = count(audio.contentLength);
      if (audioBytes === undefined) continue;
      pairs.push({ video, audio, bytes: videoBytes + audioBytes });
    }
  }
  if (pairs.length === 0) return null;
  const budget = Math.floor(tryMaxBytes * 0.98);
  const fitting = pairs.filter((pair) => pair.bytes <= budget);
  const chosen = (fitting.length > 0
    ? fitting.sort((left, right) =>
        Math.abs((number(left.video.width) ?? 0) - preferredWidth) - Math.abs((number(right.video.width) ?? 0) - preferredWidth) ||
        (number(right.audio.bitrate) ?? 0) - (number(left.audio.bitrate) ?? 0),
      )
    : pairs.sort((left, right) => left.bytes - right.bytes))[0];
  const videoUrl = string(chosen.video.url);
  const audioUrl = string(chosen.audio.url);
  return videoUrl && audioUrl ? { video: videoUrl, audio: audioUrl } : null;
}

function adaptiveFormats(payload: unknown): Json[] {
  const root = object(payload) ? payload : null;
  const streaming = root && object(root.streamingData) ? root.streamingData : null;
  return streaming && Array.isArray(streaming.adaptiveFormats) ? streaming.adaptiveFormats.filter(object) : [];
}

function bestAudio(formats: Json[]): string | null {
  const candidates = formats.filter((format) => Boolean(string(format.url)) && string(format.mimeType)?.startsWith("audio/mp4") === true);
  const best = candidates.reduce<Json | null>((current, format) => {
    if (!current) {
      return format;
    }
    // YouTube's default can be a dub, and bitrate varies between languages.
    // Select the original track before comparing audio quality.
    const preference = audioPreference(format) - audioPreference(current);
    if (preference !== 0) {
      return preference > 0 ? format : current;
    }
    return (number(format.bitrate) ?? 0) > (number(current.bitrate) ?? 0) ? format : current;
  }, null);
  return best ? string(best.url) : null;
}

function audioPreference(format: Json): number {
  const track = object(format.audioTrack) ? format.audioTrack : null;
  if (track && /\boriginal\b/i.test(string(track.displayName) ?? "")) {
    return 2;
  }
  return track?.audioIsDefault === true ? 1 : 0;
}

export function youtubeVideoId(input: string): string | null {
  const url = asUrl(input);
  if (url.hostname === "youtu.be") {
    return cleanId(url.pathname.split("/").filter(Boolean)[0]);
  }
  const fromQuery = cleanId(url.searchParams.get("v"));
  if (fromQuery) {
    return fromQuery;
  }
  const parts = url.pathname.split("/").filter(Boolean);
  const index = parts.findIndex((part) => part === "shorts" || part === "live" || part === "embed");
  return index >= 0 ? cleanId(parts[index + 1]) : null;
}

function cleanId(value: string | null | undefined): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{11}$/.test(value) ? value : null;
}

function selectFormat(payload: unknown): string | null {
  const root = object(payload) ? payload : null;
  const streaming = root && object(root.streamingData) ? root.streamingData : null;
  const formats = streaming && Array.isArray(streaming.formats) ? streaming.formats.filter(object) : [];
  const mp4 = formats
    .filter((format) => string(format.url) && string(format.mimeType)?.startsWith("video/mp4"))
    .sort((left, right) => height(right) - height(left));
  return mp4[0] ? string(mp4[0].url) : null;
}

function height(format: Json): number {
  return number(format.height) ?? Number(string(format.qualityLabel)?.match(/(\d+)p/)?.[1] ?? 0);
}
