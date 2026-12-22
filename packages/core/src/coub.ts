import { browserUserAgent } from "./fingerprint";
import {
  asUrl,
  count,
  filename,
  isHttpUrl,
  isoFromDateString,
  number,
  object,
  PostfetchError,
  selectSizedGroups,
  string,
  type CoubExtra,
  type Json,
  type PlatformResult,
  type ResolveContext,
  type SizedCandidate,
} from "./internal";

export async function resolveCoub(input: ResolveContext): Promise<PlatformResult<"coub", CoubExtra>> {
  const permalink = coubPermalink(input.url);
  if (!permalink) {
    throw new PostfetchError(400, "Coub URL not recognized");
  }
  const response = await input.net(`https://coub.com/api/v2/coubs/${encodeURIComponent(permalink)}`, {
    headers: { accept: "application/json", "user-agent": browserUserAgent() },
  });
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(404, "Coub not found", "notFound");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(response.status, `Coub lookup failed: ${response.status}`, "unavailable");
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!object(payload)) {
    throw new PostfetchError(502, "Coub response invalid");
  }

  const candidates = coubCandidates(payload, permalink, input.preferredWidth);
  if (candidates.length === 0) {
    throw new PostfetchError(404, "Coub video not found", "notFound");
  }
  const items = input.tryMaxBytes === undefined
    ? [candidates[0].item]
    : await selectSizedGroups(input.net, [candidates], input.tryMaxBytes);

  const channel = object(payload.channel) ? payload.channel : null;
  const channelPermalink = channel ? string(channel.permalink) ?? undefined : undefined;
  return {
    archiveFilename: filename(`coub_${permalink}.zip`),
    comments: [],
    id: permalink,
    items,
    metadata: {
      title: string(payload.title) ?? undefined,
      author: channel
        ? {
            handle: channelPermalink,
            name: string(channel.title) ?? undefined,
          }
        : undefined,
      createdAt: isoFromDateString(payload.published_at ?? payload.created_at),
      likeCount: count(payload.likes_count),
      viewCount: count(payload.views_count),
      extra: {
        channel: channelPermalink,
        durationSeconds: number(payload.duration) ?? undefined,
      },
    },
    platform: "coub",
  };
}

function coubPermalink(input: string): string | null {
  const match = asUrl(input).pathname.match(/^\/(?:view|embed)\/([A-Za-z0-9]+)\/?$/);
  return match ? match[1] : null;
}

function coubCandidates(payload: Json, id: string, preferredWidth: number): SizedCandidate[] {
  const headers = { "user-agent": browserUserAgent() };
  const versions = object(payload.file_versions) ? payload.file_versions : null;
  if (!versions) return [];
  const seen = new Set<string>();
  const results: SizedCandidate[] = [];

  // `share.default` is Coub's pre-muxed MP4 (video + audio together).
  const share = object(versions.share) ? string(versions.share.default) : null;
  if (share && isHttpUrl(share)) {
    seen.add(share);
    results.push({
      quality: 1000,
      item: { filename: filename(`coub_${id}.mp4`), headers, id, kind: "video", mime: "video/mp4", platform: "coub", url: share },
    });
  }

  const html5 = object(versions.html5) ? versions.html5 : null;
  const videoObj = html5 && object(html5.video) ? html5.video : null;
  const qualityOrder = preferredWidth <= 480 ? ["med", "high", "higher"] : ["higher", "high", "med"];
  for (const [rank, tier] of qualityOrder.entries()) {
    const entry = videoObj && object(videoObj[tier]) ? videoObj[tier] : null;
    const url = entry ? string(entry.url) : null;
    if (!url || !isHttpUrl(url) || seen.has(url)) continue;
    seen.add(url);
    results.push({
      quality: 500 - rank * 100,
      item: { filename: filename(`coub_${id}.mp4`), headers, id, kind: "video", mime: "video/mp4", platform: "coub", url },
    });
  }
  return results;
}
