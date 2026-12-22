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
  const headers = { referer: "https://vimeo.com/", "user-agent": browserUserAgent() };
  const payload = await fetchVimeoConfig(input.net, ref, headers);

  const video = object(payload.video) ? payload.video : null;
  const durationSeconds = video ? number(video.duration) ?? undefined : undefined;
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
    const hlsUrls = pickVimeoHlsUrls(files);
    if (hlsUrls.length === 0) {
      throw new PostfetchError(404, "Vimeo media not found", "notFound");
    }
    const clearUrl = hlsUrls.find((url) => !isDrmUrl(url));
    if (!clearUrl) {
      throw new PostfetchError(403, "Vimeo video is DRM-protected", "private");
    }
    const resolved = await resolveVimeoHls(
      input.net,
      clearUrl,
      headers,
      input.preferredWidth,
      input.tryMaxBytes,
      durationSeconds,
    );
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

  const owner = video && object(video.owner) ? video.owner : null;
  return {
    archiveFilename: filename(`vimeo_${ref.id}.zip`),
    comments: [],
    id: ref.id,
    items,
    metadata: {
      title: video ? string(video.title) ?? undefined : undefined,
      author: owner && string(owner.name) ? { name: string(owner.name)! } : undefined,
      ...(durationSeconds !== undefined ? { extra: { durationSeconds } } : {}),
    },
    platform: "vimeo",
  };
}

async function fetchVimeoConfig(
  net: ResolveContext["net"],
  ref: { hash?: string; id: string },
  headers: HeadersInit,
): Promise<Json> {
  const configUrl = new URL(`https://player.vimeo.com/video/${ref.id}/config`);
  if (ref.hash) configUrl.searchParams.set("h", ref.hash);
  const response = await net(configUrl.href, { headers });
  if (response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    if (object(payload)) return payload;
  } else {
    await response.body?.cancel().catch(() => {});
  }

  const playerUrl = new URL(`https://player.vimeo.com/video/${ref.id}`);
  if (ref.hash) playerUrl.searchParams.set("h", ref.hash);
  const htmlResponse = await net(playerUrl.href, { headers });
  if (htmlResponse.ok) {
    const html = await htmlResponse.text().catch(() => "");
    const embedded = extractPlayerConfig(html);
    if (embedded) return embedded;
  } else {
    await htmlResponse.body?.cancel().catch(() => {});
  }

  const status = htmlResponse.ok ? response.status : htmlResponse.status;
  if (status === 404) {
    throw new PostfetchError(404, "Vimeo video not found", "notFound");
  }
  if (status === 401 || status === 403) {
    throw new PostfetchError(403, "Vimeo video is private", "private");
  }
  throw new PostfetchError(status || 502, `Vimeo lookup failed: ${status || 502}`, "unavailable");
}

function extractPlayerConfig(html: string): Json | null {
  const marker = "window.playerConfig = ";
  const index = html.indexOf(marker);
  if (index < 0) return null;
  const start = index + marker.length;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed: unknown = JSON.parse(html.slice(start, i + 1));
          return object(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function isDrmUrl(url: string): boolean {
  return /\/drm\//i.test(url);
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

function pickVimeoHlsUrls(files: Json | null): string[] {
  const hls = files && object(files.hls) ? files.hls : null;
  const cdns = hls && object(hls.cdns) ? hls.cdns : null;
  if (!cdns) return [];
  const defaultCdn = string(hls?.default_cdn);
  const orderedCdns: Json[] = [];
  if (defaultCdn && object(cdns[defaultCdn])) orderedCdns.push(cdns[defaultCdn]);
  for (const [key, value] of Object.entries(cdns)) {
    if (key !== defaultCdn && object(value)) orderedCdns.push(value);
  }
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const cdn of orderedCdns) {
    for (const candidate of [string(cdn.avc_url), string(cdn.url), string(cdn.fallback_url)]) {
      if (candidate && isHttpUrl(candidate) && !seen.has(candidate)) {
        seen.add(candidate);
        urls.push(candidate);
      }
    }
  }
  return urls;
}

async function resolveVimeoHls(
  net: ResolveContext["net"],
  masterUrl: string,
  headers: HeadersInit,
  preferredWidth: number,
  tryMaxBytes?: number,
  durationSeconds?: number,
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
  if (master.variants.length === 0) return { video: masterUrl };

  const clearVariants = master.variants.filter((v) => !isDrmUrl(v.url));
  const pool = clearVariants.length > 0 ? clearVariants : master.variants;
  let variant: HlsVariant;
  if (tryMaxBytes !== undefined && durationSeconds && durationSeconds > 0) {
    const fitting = pool.filter((v) => v.bandwidth > 0 && (v.bandwidth / 8) * durationSeconds * 1.1 <= tryMaxBytes);
    if (fitting.length > 0) {
      variant = fitting.reduce((best, candidate) =>
        Math.abs(candidate.width - preferredWidth) < Math.abs(best.width - preferredWidth) ? candidate : best,
      );
    } else {
      variant = pool.reduce((smallest, candidate) =>
        (candidate.bandwidth || Infinity) < (smallest.bandwidth || Infinity) ? candidate : smallest,
      );
    }
  } else {
    variant = pool.reduce((best, candidate) =>
      Math.abs(candidate.width - preferredWidth) < Math.abs(best.width - preferredWidth) ? candidate : best,
    );
  }
  const audio = variant.audioGroup ? master.audio[variant.audioGroup] : undefined;
  return { video: variant.url, ...(audio ? { audio } : {}) };
}
