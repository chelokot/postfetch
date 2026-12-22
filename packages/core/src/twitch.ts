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
  type Json,
  type PlatformResult,
  type ResolveContext,
  type SizedCandidate,
  type TwitchExtra,
} from "./internal";

const TWITCH_GQL = "https://gql.twitch.tv/gql";
const TWITCH_WEB_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";

const CLIP_QUERY = `query($slug: ID!) {
  clip(slug: $slug) {
    id
    slug
    title
    viewCount
    createdAt
    durationSeconds
    broadcaster { login displayName }
    game { name }
    videoQualities { frameRate quality sourceURL }
    playbackAccessToken(params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }) {
      signature
      value
    }
  }
}`;

export async function resolveTwitch(input: ResolveContext): Promise<PlatformResult<"twitch", TwitchExtra>> {
  const slug = clipSlug(input.url);
  if (!slug) {
    throw new PostfetchError(400, "Twitch clip URL not recognized");
  }
  const response = await input.net(TWITCH_GQL, {
    method: "POST",
    headers: {
      "client-id": TWITCH_WEB_CLIENT_ID,
      "content-type": "application/json",
      "user-agent": browserUserAgent(),
    },
    body: JSON.stringify({ query: CLIP_QUERY, variables: { slug } }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(response.status, `Twitch clip lookup failed: ${response.status}`, "unavailable");
  }
  const payload: unknown = await response.json().catch(() => null);
  const data = object(payload) && object(payload.data) ? payload.data : null;
  const clip = data && object(data.clip) ? data.clip : null;
  if (!clip) {
    throw new PostfetchError(404, "Twitch clip not found", "notFound");
  }

  const token = object(clip.playbackAccessToken) ? clip.playbackAccessToken : null;
  const sig = token ? string(token.signature) : null;
  const tokenValue = token ? string(token.value) : null;
  const rawQualities = Array.isArray(clip.videoQualities) ? clip.videoQualities.filter(object) : [];
  if (!sig || !tokenValue || rawQualities.length === 0) {
    throw new PostfetchError(404, "Twitch clip video unavailable", "unavailable");
  }

  const seen = new Set<string>();
  const qualities: Array<{ height: number; url: string }> = [];
  for (const entry of rawQualities) {
    const sourceUrl = string(entry.sourceURL);
    if (!sourceUrl || !isHttpUrl(sourceUrl) || seen.has(sourceUrl)) continue;
    seen.add(sourceUrl);
    const signed = new URL(sourceUrl);
    signed.searchParams.set("sig", sig);
    signed.searchParams.set("token", tokenValue);
    const height = Number(string(entry.quality)?.replace(/\D+/g, "") ?? 0);
    qualities.push({ height: Number.isFinite(height) ? height : 0, url: signed.href });
  }
  if (qualities.length === 0) {
    throw new PostfetchError(404, "Twitch clip video unavailable", "unavailable");
  }

  // Approximate width from 16:9 height so preferredWidth selects the matching rendition.
  const targetHeight = Math.round(input.preferredWidth * (9 / 16));
  const best = qualities.reduce((current, candidate) =>
    Math.abs(candidate.height - targetHeight) < Math.abs(current.height - targetHeight) ? candidate : current,
  );
  const ordered = [
    best,
    ...qualities.filter((entry) => entry.url !== best.url).sort((a, b) => b.height - a.height),
  ];
  const headers = { "user-agent": browserUserAgent() };
  const id = string(clip.slug) ?? slug;
  const candidates: SizedCandidate[] = ordered.map((entry, index) => ({
    quality: entry.height || ordered.length - index,
    item: {
      filename: filename(`twitch_${id}.mp4`),
      headers,
      id,
      kind: "video",
      mime: "video/mp4",
      platform: "twitch",
      url: entry.url,
    },
  }));
  const items = input.tryMaxBytes === undefined
    ? [candidates[0].item]
    : await selectSizedGroups(input.net, [candidates], input.tryMaxBytes);

  const broadcaster = object(clip.broadcaster) ? clip.broadcaster : null;
  const game = object(clip.game) ? clip.game : null;
  const login = broadcaster ? string(broadcaster.login) ?? undefined : undefined;
  const displayName = broadcaster ? string(broadcaster.displayName) ?? undefined : undefined;
  const durationSeconds = number(clip.durationSeconds) ?? undefined;
  return {
    archiveFilename: filename(`twitch_${id}.zip`),
    comments: [],
    id,
    items,
    metadata: {
      title: string(clip.title) ?? undefined,
      author: login || displayName ? { handle: login, name: displayName } : undefined,
      createdAt: isoFromDateString(clip.createdAt),
      viewCount: count(clip.viewCount),
      extra: {
        broadcaster: login,
        game: game ? string(game.name) ?? undefined : undefined,
        durationSeconds,
      },
    },
    platform: "twitch",
  };
}

function clipSlug(input: string): string | null {
  const url = asUrl(input);
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);
  if (host === "clips.twitch.tv") {
    return parts[0] && /^[A-Za-z0-9_-]+$/.test(parts[0]) ? parts[0] : null;
  }
  const clipIndex = parts.indexOf("clip");
  if (clipIndex >= 0 && parts[clipIndex + 1] && /^[A-Za-z0-9_-]+$/.test(parts[clipIndex + 1])) {
    return parts[clipIndex + 1];
  }
  return null;
}
