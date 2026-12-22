import { describe, expect, test } from "bun:test";
import { assembleHls, cachePlaylistText, isMasterPlaylist, parseMaster } from "../src/hls";
import { createNet } from "../src/internal";

// A fetch stub that serves fixed bodies per URL prefix and honours Range requests
// (needed for byte-range HLS segments).
function stubFetch(routes: Record<string, Uint8Array | string>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const key = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (!key) {
      return new Response("not found", { status: 404 });
    }
    const value = routes[key];
    if (typeof value === "string") {
      return new Response(value);
    }
    const range = new Headers(init?.headers).get("range");
    const match = range?.match(/bytes=(\d+)-(\d+)/);
    const body = match ? value.subarray(Number(match[1]), Number(match[2]) + 1) : value;
    return new Response(new Uint8Array(body));
  }) as typeof fetch;
}

describe("parseMaster", () => {
  test("keeps default selection unless original audio is requested, independently per group", () => {
    const text = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="German",DEFAULT=YES,URI="german.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English - original",DEFAULT=NO,URI="english.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="b",NAME="French - original",DEFAULT=NO,URI="french.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="b",NAME="English",DEFAULT=YES,URI="dub.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="c",NAME="First",DEFAULT=NO,URI="first.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="c",NAME="Default",DEFAULT=YES,URI="default.m3u8"',
    ].join("\n");
    const base = "https://cdn.test/master.m3u8";
    expect(parseMaster(text, base).audio).toEqual({
      a: "https://cdn.test/german.m3u8", b: "https://cdn.test/dub.m3u8", c: "https://cdn.test/default.m3u8",
    });
    expect(parseMaster(text, base, { preferOriginalAudio: true }).audio).toEqual({
      a: "https://cdn.test/english.m3u8", b: "https://cdn.test/french.m3u8", c: "https://cdn.test/default.m3u8",
    });
  });

  test("reads variants and the audio group", () => {
    const text = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio1",NAME="1",URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=378552,RESOLUTION=234x416,AUDIO="audio1"',
      "240w.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=896408,RESOLUTION=486x864,AUDIO="audio1"',
      "486w.m3u8",
    ].join("\n");
    const master = parseMaster(text, "https://cdn.test/v/master.m3u8");

    expect(isMasterPlaylist(text)).toBe(true);
    expect(master.audio).toEqual({ audio1: "https://cdn.test/v/audio.m3u8" });
    expect(master.variants).toEqual([
      { width: 234, height: 416, bandwidth: 378552, url: "https://cdn.test/v/240w.m3u8", audioGroup: "audio1" },
      { width: 486, height: 864, bandwidth: 896408, url: "https://cdn.test/v/486w.m3u8", audioGroup: "audio1" },
    ]);
  });
});

describe("assembleHls", () => {
  test("retries interrupted playlists and byte-range segments with the same headers", async () => {
    const calls = new Map<string, number>();
    const playlist = '#EXTM3U\n#EXT-X-MAP:URI="data.cmfv",BYTERANGE="2@0"\n#EXT-X-BYTERANGE:2@2\ndata.cmfv';
    const fetch = (async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get("x-media")).toBe("required");
      const range = headers.get("range");
      const key = `${url} ${range ?? ""}`;
      const count = (calls.get(key) ?? 0) + 1;
      calls.set(key, count);
      if (count === 1 && (url.endsWith(".m3u8") || range === "bytes=2-3")) {
        let pulls = 0;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulls++ === 0) controller.enqueue(Uint8Array.of(99));
            else controller.error(new TypeError("error reading a body from connection"));
          },
        }));
      }
      return new Response(url.endsWith(".m3u8") ? playlist : range === "bytes=0-1" ? Uint8Array.of(1, 2) : Uint8Array.of(3, 4));
    }) as typeof globalThis.fetch;
    const bytes = await assembleHls(createNet(fetch), "https://cdn.test/playlist.m3u8", { "x-media": "required" });
    expect(bytes).toEqual(Uint8Array.of(1, 2, 3, 4));
    expect(Object.fromEntries(calls)).toEqual({
      "https://cdn.test/playlist.m3u8 ": 2,
      "https://cdn.test/data.cmfv bytes=0-1": 1,
      "https://cdn.test/data.cmfv bytes=2-3": 2,
    });
  });

  test("concatenates an init segment and separate media segments", async () => {
    const playlist = ["#EXTM3U", '#EXT-X-MAP:URI="init.mp4"', "#EXTINF:2", "seg0.m4s", "#EXTINF:2", "seg1.m4s"].join("\n");
    const net = createNet(
      stubFetch({
        "https://cdn.test/a/playlist.m3u8": playlist,
        "https://cdn.test/a/init.mp4": Uint8Array.of(1, 2),
        "https://cdn.test/a/seg0.m4s": Uint8Array.of(3, 4),
        "https://cdn.test/a/seg1.m4s": Uint8Array.of(5, 6),
      }),
    );
    const bytes = await assembleHls(net, "https://cdn.test/a/playlist.m3u8", {});
    expect([...bytes]).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("fetches byte-range segments of a single CMAF file", async () => {
    const playlist = [
      "#EXTM3U",
      '#EXT-X-MAP:URI="data.cmfv",BYTERANGE="2@0"',
      "#EXTINF:2",
      "#EXT-X-BYTERANGE:3@2",
      "data.cmfv",
      "#EXTINF:2",
      "#EXT-X-BYTERANGE:2@5",
      "data.cmfv",
    ].join("\n");
    const net = createNet(
      stubFetch({
        "https://cdn.test/b/playlist.m3u8": playlist,
        "https://cdn.test/b/data.cmfv": Uint8Array.of(10, 11, 12, 13, 14, 15, 16),
      }),
    );
    const bytes = await assembleHls(net, "https://cdn.test/b/playlist.m3u8", {});
    expect([...bytes]).toEqual([10, 11, 12, 13, 14, 15, 16]);
  });

  test("serializes long playlists (>64 segments) to avoid CDN burst 401s", async () => {
    const count = 70;
    const playlist = [
      "#EXTM3U",
      ...Array.from({ length: count }, (_, i) => `#EXTINF:4\nseg${i}.m4s`),
    ].join("\n");
    let inFlight = 0;
    let maxInFlight = 0;
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith(".m3u8")) return new Response(playlist);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      const idx = Number(url.match(/seg(\d+)\.m4s/)?.[1] ?? 0);
      return new Response(Uint8Array.of(idx));
    }) as typeof globalThis.fetch;

    const bytes = await assembleHls(createNet(fetch), "https://cdn.test/long/playlist.m3u8", {});
    expect(maxInFlight).toBe(1);
    expect(bytes).toHaveLength(count);
    expect(bytes[0]).toBe(0);
    expect(bytes[count - 1]).toBe(count - 1);
  });

  test("coalesces contiguous media byte-range segments on the same URL into one HTTP request", async () => {
    const ranges: string[] = [];
    const data = Uint8Array.from({ length: 24 }, (_, i) => i + 1);
    const playlist = [
      "#EXTM3U",
      '#EXT-X-MAP:URI="cmaf.mp4",BYTERANGE="4@0"',
      ...Array.from({ length: 5 }, (_, i) => `#EXTINF:2\n#EXT-X-BYTERANGE:4@${(i + 1) * 4}\ncmaf.mp4`),
    ].join("\n");
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(".m3u8")) return new Response(playlist);
      const range = new Headers(init?.headers).get("range")!;
      ranges.push(range);
      const match = range.match(/bytes=(\d+)-(\d+)/)!;
      return new Response(new Uint8Array(data.subarray(Number(match[1]), Number(match[2]) + 1)));
    }) as typeof globalThis.fetch;

    const bytes = await assembleHls(createNet(fetch), "https://cdn.test/coalesce/playlist.m3u8", {});
    expect([...bytes]).toEqual([...data]);
    expect(ranges).toEqual(["bytes=0-3", "bytes=4-23"]);
  });

  test("backs off concurrency on burst 401/429 and reuses cached playlist text", async () => {
    const playlistUrl = "https://cdn.test/aimd/playlist.m3u8";
    const playlist = ["#EXTM3U", "#EXTINF:2", "s0.m4s", "#EXTINF:2", "s1.m4s", "#EXTINF:2", "s2.m4s", "#EXTINF:2", "s3.m4s"].join("\n");
    let playlistRequests = 0;
    let burstTriggered = false;
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === playlistUrl) {
        playlistRequests += 1;
        return new Response(playlist);
      }
      if (!burstTriggered && url.endsWith("s1.m4s")) {
        burstTriggered = true;
        return new Response("burst", { status: 401 });
      }
      const idx = Number(url.match(/s(\d)\.m4s/)?.[1] ?? 0);
      return new Response(Uint8Array.of(idx + 10));
    }) as typeof globalThis.fetch;

    cachePlaylistText(fetch, playlistUrl, playlist);
    const bytes = await assembleHls(createNet(fetch), playlistUrl, {}, { baseFetch: fetch, concurrency: 4 });
    expect([...bytes]).toEqual([10, 11, 12, 13]);
    expect(playlistRequests).toBe(0);
    expect(burstTriggered).toBe(true);
  });
});
