import { browserUserAgent } from "./fingerprint";
import {
  asUrl,
  count,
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
  type StreamableExtra,
} from "./internal";

export async function resolveStreamable(input: ResolveContext): Promise<PlatformResult<"streamable", StreamableExtra>> {
  const id = streamableId(input.url);
  if (!id) {
    throw new PostfetchError(400, "Streamable URL not recognized");
  }
  const response = await input.net(`https://api.streamable.com/videos/${encodeURIComponent(id)}`, {
    headers: { accept: "application/json", "user-agent": browserUserAgent() },
  });
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(404, "Streamable video not found", "notFound");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(response.status, `Streamable lookup failed: ${response.status}`, "unavailable");
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!object(payload)) {
    throw new PostfetchError(502, "Streamable response invalid");
  }

  const files = object(payload.files) ? payload.files : null;
  const entries: Array<{ duration?: number; size?: number; url: string; width: number }> = [];
  const seen = new Set<string>();
  if (files) {
    for (const [key, raw] of Object.entries(files)) {
      if (!object(raw)) continue;
      if (!key.startsWith("mp4") && key !== "original") continue;
      const rawUrl = string(raw.url);
      if (!rawUrl) continue;
      const normalized = rawUrl.replace(/^https?:(https?:\/\/)/i, "$1");
      const url = normalized.startsWith("//") ? `https:${normalized}` : normalized;
      if (!isHttpUrl(url) || seen.has(url)) continue;
      seen.add(url);
      const rawDuration = number(raw.duration);
      const rawSize = count(raw.size);
      entries.push({
        duration: rawDuration && rawDuration > 0 ? rawDuration : undefined,
        size: rawSize && rawSize > 0 ? rawSize : undefined,
        url,
        width: number(raw.width) ?? 0,
      });
    }
  }
  if (entries.length === 0) {
    throw new PostfetchError(404, "Streamable video not found", "notFound");
  }

  const best = entries.reduce((current, candidate) =>
    Math.abs(candidate.width - input.preferredWidth) < Math.abs(current.width - input.preferredWidth) ? candidate : current,
  );
  const ordered = [best, ...entries.filter((e) => e.url !== best.url).sort((a, b) => b.width - a.width)];
  const headers = { "user-agent": browserUserAgent() };
  let chosenUrl = ordered[0].url;

  if (input.tryMaxBytes !== undefined && ordered.length > 1) {
    const allHaveSize = ordered.every((entry) => entry.size !== undefined);
    if (allHaveSize) {
      const fitting = ordered.find((entry) => entry.size! <= input.tryMaxBytes!);
      const smallest = ordered.reduce((min, entry) => (entry.size! < min.size! ? entry : min));
      chosenUrl = (fitting ?? (smallest.size! < ordered[0].size! ? smallest : ordered[0])).url;
    } else {
      const candidates: SizedCandidate[] = ordered.map((entry, index) => ({
        quality: entry.width || ordered.length - index,
        item: { filename: filename(`streamable_${id}.mp4`), headers, id, kind: "video", mime: "video/mp4", platform: "streamable", url: entry.url },
      }));
      chosenUrl = (await selectSizedGroups(input.net, [candidates], input.tryMaxBytes))[0].url;
    }
  }

  const durationSeconds = ordered.find((e) => e.duration !== undefined)?.duration;
  return {
    archiveFilename: filename(`streamable_${id}.zip`),
    comments: [],
    id,
    items: [{
      filename: filename(`streamable_${id}.mp4`),
      headers,
      id,
      kind: "video",
      mime: "video/mp4",
      platform: "streamable",
      url: chosenUrl,
    }],
    metadata: {
      title: string(payload.title) ?? undefined,
      ...(durationSeconds !== undefined ? { extra: { durationSeconds } } : {}),
    },
    platform: "streamable",
  };
}

function streamableId(input: string): string | null {
  const match = asUrl(input).pathname.match(/^\/(?:(?:e|o|s|t)\/)?([A-Za-z0-9]+)\/?$/);
  return match ? match[1] : null;
}
