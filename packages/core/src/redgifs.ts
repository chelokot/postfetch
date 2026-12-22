import { browserUserAgent } from "./fingerprint";
import {
  asUrl,
  count,
  filename,
  isHttpUrl,
  isoFromEpochSeconds,
  number,
  object,
  PostfetchError,
  selectSizedGroups,
  string,
  type Net,
  type PlatformResult,
  type RedgifsExtra,
  type ResolveContext,
  type SizedCandidate,
} from "./internal";

const TOKEN_TTL_MS = 20 * 60 * 1000;
const tokenCache = new WeakMap<typeof fetch, { expiresAt: number; token: string }>();

export async function resolveRedgifs(input: ResolveContext): Promise<PlatformResult<"redgifs", RedgifsExtra>> {
  const id = redgifsId(input.url);
  if (!id) {
    throw new PostfetchError(400, "RedGifs URL not recognized");
  }
  const token = await tempToken(input.fetch, input.net);
  let response = await fetchGif(input.net, id, token);
  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    const refreshed = await tempToken(input.fetch, input.net, true);
    response = await fetchGif(input.net, id, refreshed);
  }
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(404, "RedGifs video not found", "notFound");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(response.status, `RedGifs lookup failed: ${response.status}`, "unavailable");
  }
  const payload: unknown = await response.json().catch(() => null);
  const gif = object(payload) && object(payload.gif) ? payload.gif : null;
  const urls = gif && object(gif.urls) ? gif.urls : null;
  const hd = urls ? string(urls.hd) : null;
  const sd = urls ? string(urls.sd) : null;
  const rawOrder = input.preferredWidth >= 540 ? [hd, sd] : [sd, hd];
  const validUrls = [...new Set(rawOrder.filter((u): u is string => Boolean(u && isHttpUrl(u))))];
  if (!gif || validUrls.length === 0) {
    throw new PostfetchError(404, "RedGifs video not found", "notFound");
  }

  const headers = { referer: "https://www.redgifs.com/", "user-agent": browserUserAgent() };
  const candidates: SizedCandidate[] = validUrls.map((url, index) => ({
    quality: validUrls.length - index,
    item: {
      filename: filename(`redgifs_${id}.mp4`),
      headers,
      id,
      kind: "video",
      mime: "video/mp4",
      platform: "redgifs",
      url,
    },
  }));
  const items = input.tryMaxBytes === undefined
    ? [candidates[0].item]
    : await selectSizedGroups(input.net, [candidates], input.tryMaxBytes);

  const handle = string(gif.userName) ?? undefined;
  const tags = Array.isArray(gif.tags) ? gif.tags.filter((tag): tag is string => typeof tag === "string") : [];
  return {
    archiveFilename: filename(`redgifs_${id}.zip`),
    comments: [],
    id,
    items,
    metadata: {
      text: string(gif.description) ?? undefined,
      author: handle ? { handle } : undefined,
      createdAt: isoFromEpochSeconds(gif.createDate),
      likeCount: count(gif.likes),
      viewCount: count(gif.views),
      nsfw: true,
      extra: {
        durationSeconds: number(gif.duration) ?? undefined,
        tags: tags.length > 0 ? tags : undefined,
      },
    },
    platform: "redgifs",
  };
}

function redgifsId(input: string): string | null {
  const match = asUrl(input).pathname.match(/^\/(?:watch|ifr)\/([A-Za-z0-9]+)/i);
  return match ? match[1].toLowerCase() : null;
}

async function tempToken(baseFetch: typeof fetch, net: Net, forceRefresh = false): Promise<string> {
  const cached = !forceRefresh ? tokenCache.get(baseFetch) : undefined;
  if (cached && cached.expiresAt > Date.now()) {
    return cached.token;
  }
  const response = await net("https://api.redgifs.com/v2/auth/temporary", {
    headers: { accept: "application/json", "user-agent": browserUserAgent() },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new PostfetchError(response.status, `RedGifs auth failed: ${response.status}`);
  }
  const payload: unknown = await response.json().catch(() => null);
  const token = object(payload) ? string(payload.token) : null;
  if (!token) {
    throw new PostfetchError(502, "RedGifs token not found");
  }
  tokenCache.set(baseFetch, { expiresAt: Date.now() + TOKEN_TTL_MS, token });
  return token;
}

function fetchGif(net: Net, id: string, token: string): Promise<Response> {
  return net(`https://api.redgifs.com/v2/gifs/${encodeURIComponent(id)}`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      "user-agent": browserUserAgent(),
    },
  });
}
