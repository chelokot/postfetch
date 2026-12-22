import { browserUserAgent } from "./fingerprint";
import { isMasterPlaylist, parseMaster, type HlsVariant } from "./hls";
import {
  asUrl,
  filename,
  isHttpUrl,
  number,
  object,
  PostfetchError,
  selectSizedGroups,
  string,
  type Json,
  type PlatformResult,
  type ResolveContext,
  type SizedCandidate,
  type VimeoExtra,
} from "./internal";

export async function resolveVimeo(input: ResolveContext): Promise<PlatformResult<"vimeo", VimeoExtra>> {
  const ref = parseVimeoUrl(input.url);
  if (!ref) {
    throw new PostfetchError(400, "Vimeo video URL not recognized");
  }
  const configUrl = new URL(`https://player.vimeo.com/video/${ref.id}/config`);
  if (ref.hash) configUrl.searchParams.set("h", ref.hash);
  const headers = { referer: "https://vimeo.com/", "user-agent": browserUserAgent() };
  const response = await input.net(configUrl.href, { headers });
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(404, "Vimeo video not found", "notFound");
  }
  if (response.status === 403) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(403, "Vimeo video is private", "private");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(response.status, `Vimeo lookup failed: ${response.status}`, "unavailable");
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!object(payload)) {
    throw new PostfetchError(502, "Vimeo config invalid");
  }

  const request = object(payload.request) ? payload.request : null;
  const files = request && object(request.files) ? request.files : null;
  const progressive = files && Array.isArray(files.progressive) ? files.progressive.filter(object) : [];

  let items;
  if (progressive.length > 0) {
    const candidates = progressiveCandidates(progressive, ref.id, headers, input.preferredWidth);
    if (candidates.length === 0) {
      throw new PostfetchError(404, "Vimeo media not found", "notFound");
    }
    items = input.tryMaxBytes === undefined
      ? [candidates[0].item]
      : await selectSizedGroups(input.net, [candidates], input.tryMaxBytes);
  } else {
    const hlsUrl = pickVimeoHlsUrl(files);
    if (!hlsUrl) {
      throw new PostfetchError(404, "Vimeo media not found", "notFound");
    }
    const resolved = await resolveVimeoHls(input.net, hlsUrl, headers, input.preferredWidth);
    items = [{
      filename: filename(`vimeo_${ref.id}.mp4`),
      headers,
      hls: true,
      id: ref.id,
      kind: "video" as const,
      mime: "video/mp4",
      platform: "vimeo" as const,
      url: resolved.video,
      ...(resolved.audio ? { audio: { headers, url: resolved.audio } } : {}),
    }];
  }

  const video = object(payload.video) ? payload.video : null;
  const owner = video && object(video.owner) ? video.owner : null;
  return {
    archiveFilename: filename(`vimeo_${ref.id}.zip`),
    comments: [],
    id: ref.id,
    items,
    metadata: {
      title: video ? string(video.title) ?? undefined : undefined,
      author: owner && string(owner.name) ? { name: string(owner.name)! } : undefined,
      extra: {
        durationSeconds: video ? number(video.duration) ?? undefined : undefined,
      },
    },
    platform: "vimeo",
  };
}

function parseVimeoUrl(input: string): { hash?: string; id: string } | null {
  const url = asUrl(input);
  const queryHash = url.searchParams.get("h") ?? undefined;
  const direct = url.pathname.match(/^\/(?:video\/|manage\/videos\/)?(\d+)(?:\/([a-f0-9]+))?\/?$/i);
  if (direct) {
    return { id: direct[1], hash: direct[2] ?? queryHash };
  }
  const nested = url.pathname.match(/\/(?:channels\/[^/]+|groups\/[^/]+\/videos|album\/\d+\/video|ondemand\/[^/]+)\/(\d+)\/?$/i);
  if (nested) {
    return { id: nested[1], hash: queryHash };
  }
  return null;
}

function progressiveCandidates(
  progressive: Json[],
  id: string,
  headers: HeadersInit,
  preferredWidth: number,
): SizedCandidate[] {
  const seen = new Set<string>();
  const entries: Array<{ url: string; width: number }> = [];
  for (const entry of progressive) {
    const url = string(entry.url);
    if (!url || !isHttpUrl(url) || seen.has(url)) continue;
    seen.add(url);
    entries.push({ url, width: number(entry.width) ?? 0 });
  }
  if (entries.length === 0) return [];
  const best = entries.reduce((current, candidate) =>
    Math.abs(candidate.width - preferredWidth) < Math.abs(current.width - preferredWidth) ? candidate : current,
  );
  const ordered = [best, ...entries.filter((e) => e.url !== best.url).sort((a, b) => b.width - a.width)];
  return ordered.map((entry, index) => ({
    quality: entry.width || ordered.length - index,
    item: {
      filename: filename(`vimeo_${id}.mp4`),
      headers,
      id,
      kind: "video",
      mime: "video/mp4",
      platform: "vimeo",
      url: entry.url,
    },
  }));
}

function pickVimeoHlsUrl(files: Json | null): string | null {
  const hls = files && object(files.hls) ? files.hls : null;
  const cdns = hls && object(hls.cdns) ? hls.cdns : null;
  if (!cdns) return null;
  const defaultCdn = string(hls?.default_cdn);
  const preferred = defaultCdn && object(cdns[defaultCdn]) ? cdns[defaultCdn] : Object.values(cdns).find(object);
  if (!preferred) return null;
  const url = string(preferred.avc_url) ?? string(preferred.url);
  return url && isHttpUrl(url) ? url : null;
}

async function resolveVimeoHls(
  net: ResolveContext["net"],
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
