import { describe, expect, test } from "bun:test";
import { youtubeVideoId } from "../src/youtube";
import { PostfetchError, postfetch } from "../src/index";

describe("youtube url parsing", () => {
  test("extracts watch, shorts, live, embed and youtu.be ids", () => {
    expect(youtubeVideoId("https://www.youtube.com/watch?v=vPwaXytZcgI")).toBe("vPwaXytZcgI");
    expect(youtubeVideoId("https://www.youtube.com/shorts/r5FpeOJItbw")).toBe("r5FpeOJItbw");
    expect(youtubeVideoId("https://www.youtube.com/live/ENxZS6PUDuI?feature=shared")).toBe("ENxZS6PUDuI");
    expect(youtubeVideoId("https://www.youtube.com/embed/vPwaXytZcgI")).toBe("vPwaXytZcgI");
    expect(youtubeVideoId("https://youtu.be/vPwaXytZcgI")).toBe("vPwaXytZcgI");
  });

  test("rejects non-video youtube links", () => {
    expect(youtubeVideoId("https://www.youtube.com/@youtube")).toBeNull();
  });
});

const manifest = [
  "#EXTM3U",
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Original",DEFAULT=YES,URI="audio.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Dub",DEFAULT=NO,URI="dub.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2500000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=720x1280,AUDIO="aac"',
  "ts-video.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="vp09.00.21.08,mp4a.40.2",RESOLUTION=360x640,AUDIO="aac"',
  "small.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=1700000,CODECS="vp09.00.31.08,mp4a.40.2",RESOLUTION=720x1280,AUDIO="aac"',
  "video.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=2700000,CODECS="vp09.00.40.08,mp4a.40.2",RESOLUTION=1080x1920,AUDIO="aac"',
  "large.m3u8",
].join("\n");

function youtubeFetch(options: {
  videoStatus?: number;
  audioStatus?: number;
  primaryUnavailable?: boolean;
  primaryStatus?: string;
  primaryReason?: string;
  visionUnavailable?: boolean;
  visionStatus?: string;
  visionReason?: string;
  missingManifest?: boolean;
  manifest?: string;
  playlist?: string;
  audioFormats?: Record<string, unknown>[];
} = {}) {
  const clients: string[] = [];
  const probes: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/youtubei/v1/player")) {
      const body = JSON.parse(String(init?.body));
      const client = body.context.client.clientName;
      clients.push(client);
      if (client === "IOS_PRODUCER") {
        expect(new Headers(init?.headers).get("x-youtube-client-name")).toBe("92");
        return Response.json({
          playabilityStatus: {
            status: options.primaryStatus ?? (options.primaryUnavailable ? "ERROR" : "OK"),
            reason: options.primaryReason ?? "iOS producer unavailable",
          },
          streamingData: { adaptiveFormats: [
            { url: "https://cdn.test/direct-video.mp4", mimeType: 'video/mp4; codecs="avc1.4d401f"', width: 720 },
            ...(options.audioFormats ?? [{ url: "https://cdn.test/direct-audio.m4a", mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000 }]),
          ] },
          videoDetails: { title: "Direct clip" },
        });
      }
      expect(client).toBe("VISIONOS");
      expect(new Headers(init?.headers).get("x-youtube-client-name")).toBe("101");
      expect(body.videoId).toBe("7KZQlvBXphg");
      return Response.json({
        playabilityStatus: {
          status: options.visionStatus ?? (options.visionUnavailable ? "LOGIN_REQUIRED" : "OK"),
          reason: options.visionReason ?? "Sign in required",
        },
        streamingData: options.missingManifest ? {} : { hlsManifestUrl: "https://cdn.test/master.m3u8" },
        videoDetails: { title: "Fallback clip", author: "Creator", lengthSeconds: "67" },
      });
    }
    if (url.includes("/direct-")) {
      probes.push(url);
      // The real CDN accepts a Range probe while rejecting the full GET.
      if (new Headers(init?.headers).has("range") || init?.method === "HEAD") {
        return new Response(Uint8Array.of(0), { status: 206 });
      }
      return new Response(Uint8Array.of(0), { status: (url.includes("audio") ? options.audioStatus : options.videoStatus) ?? 200 });
    }
    if (url.endsWith("/master.m3u8")) return new Response(options.manifest ?? manifest);
    if (url.endsWith(".m3u8")) {
      expect(new Headers(init?.headers).get("user-agent")).toContain("Safari");
      return new Response(options.playlist ?? '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4,\nsegment.m4s\n#EXT-X-ENDLIST');
    }
    throw new Error(`Unexpected URL ${url}`);
  }) as typeof globalThis.fetch;
  return { fetch, clients, probes };
}

describe("YouTube client fallback", () => {
  const url = "https://www.youtube.com/shorts/7KZQlvBXphg";

  test("keeps working direct streams and probes both tracks", async () => {
    const stub = youtubeFetch();
    const result = await postfetch(url, stub);
    expect(result.items[0].url).toBe("https://cdn.test/direct-video.mp4");
    expect(result.items[0].hls).toBeUndefined();
    expect(stub.clients).toEqual(["IOS_PRODUCER"]);
    expect(stub.probes).toHaveLength(2);
  });

  for (const originalFirst of [false, true]) {
    test(`prefers original direct audio over a higher bitrate default dub (original first: ${originalFirst})`, async () => {
      const original = {
        url: "https://cdn.test/direct-original-audio.m4a", mimeType: "audio/mp4", bitrate: 128000,
        audioTrack: { id: "en-US.4", displayName: "English (US) original", audioIsDefault: false },
      };
      const dub = {
        url: "https://cdn.test/direct-dub-audio.m4a", mimeType: "audio/mp4", bitrate: 192000,
        audioTrack: { id: "de-DE.10", displayName: "German (DE)", audioIsDefault: true },
      };
      const lowQualityOriginal = { ...original, url: "https://cdn.test/direct-low-audio.m4a", bitrate: 48000 };
      const audioFormats = originalFirst ? [lowQualityOriginal, original, dub] : [dub, lowQualityOriginal, original];
      const stub = youtubeFetch({ audioFormats });
      const result = await postfetch(url, stub);
      expect(result.items[0].audio?.url).toBe(original.url);
      expect(stub.probes).toContain(original.url);
      expect(stub.probes).not.toContain(dub.url);
    });
  }

  test("prefers a non-English original over an English dub", async () => {
    const result = await postfetch(url, youtubeFetch({ audioFormats: [
      { url: "https://cdn.test/direct-english-audio.m4a", mimeType: "audio/mp4", bitrate: 192000,
        audioTrack: { displayName: "English", audioIsDefault: true } },
      { url: "https://cdn.test/direct-french-audio.m4a", mimeType: "audio/mp4", bitrate: 128000,
        audioTrack: { displayName: "French (original)", audioIsDefault: false } },
    ] }));
    expect(result.items[0].audio?.url).toBe("https://cdn.test/direct-french-audio.m4a");
  });

  test("uses default direct audio when the original is not identified", async () => {
    const result = await postfetch(url, youtubeFetch({ audioFormats: [
      { url: "https://cdn.test/direct-dub-audio.m4a", mimeType: "audio/mp4", bitrate: 192000,
        audioTrack: { displayName: "German", audioIsDefault: false } },
      { url: "https://cdn.test/direct-default-audio.m4a", mimeType: "audio/mp4", bitrate: 128000,
        audioTrack: { displayName: "English", audioIsDefault: true } },
    ] }));
    expect(result.items[0].audio?.url).toBe("https://cdn.test/direct-default-audio.m4a");
  });

  test("keeps bitrate selection for direct audio without track metadata", async () => {
    const result = await postfetch(url, youtubeFetch({ audioFormats: [
      { url: "https://cdn.test/direct-low-audio.m4a", mimeType: "audio/mp4", bitrate: 48000 },
      { url: "https://cdn.test/direct-high-audio.m4a", mimeType: "audio/mp4", bitrate: 128000 },
    ] }));
    expect(result.items[0].audio?.url).toBe("https://cdn.test/direct-high-audio.m4a");
  });

  test("prefers original HLS audio when all tracks are non-default, as in Yj9EHWVZAIA", async () => {
    const reportedManifest = manifest
      .replaceAll('NAME="Original",DEFAULT=YES', 'NAME="American English - original",DEFAULT=NO')
      .replace('#EXTM3U', '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Deutsch (Deutschland) - dubbed-auto",DEFAULT=NO,URI="german.m3u8"');
    const result = await postfetch(url, youtubeFetch({ videoStatus: 403, manifest: reportedManifest }));
    expect(result.items[0].audio?.url).toBe("https://cdn.test/audio.m3u8");
  });

  test("prefers original HLS audio over the default dub", async () => {
    const dubbedManifest = manifest
      .replaceAll('NAME="Original",DEFAULT=YES', 'NAME="French - original",DEFAULT=NO')
      .replaceAll('NAME="Dub",DEFAULT=NO', 'NAME="English - dubbed",DEFAULT=YES');
    const result = await postfetch(url, youtubeFetch({ videoStatus: 403, manifest: dubbedManifest }));
    expect(result.items[0].audio?.url).toBe("https://cdn.test/audio.m3u8");
  });

  for (const track of ["video", "audio"] as const) {
    test(`falls back when the direct ${track} stream returns 403`, async () => {
      const stub = youtubeFetch({ [`${track}Status`]: 403 });
      const result = await postfetch(url, stub);
      expect(stub.clients).toEqual(["IOS_PRODUCER", "VISIONOS"]);
      expect(result.items[0]).toMatchObject({
        hls: true, mime: "video/mp4", url: "https://cdn.test/video.m3u8",
        audio: { url: "https://cdn.test/audio.m3u8" },
      });
      expect(result.metadata).toMatchObject({ title: "Fallback clip", author: { name: "Creator" } });
    });
  }

  test("uses the preferred width when selecting a supported HLS variant", async () => {
    const stub = youtubeFetch({ videoStatus: 403 });
    const result = await postfetch(url, { ...stub, preferredWidth: 1080 });
    expect(result.items[0].url).toBe("https://cdn.test/large.m3u8");
  });

  test("falls back when the primary player is unavailable", async () => {
    const stub = youtubeFetch({ primaryUnavailable: true });
    expect((await postfetch(url, stub)).items[0].hls).toBe(true);
    expect(stub.probes).toHaveLength(0);
  });

  test("attaches typed reasons for age-restricted, private, deleted and unavailable videos", async () => {
    const cases = [
      ["LOGIN_REQUIRED", "Sign in to confirm your age", 403, "ageRestricted"],
      ["LOGIN_REQUIRED", "This video is private", 403, "private"],
      ["ERROR", "This video has been removed by the uploader", 404, "deleted"],
      ["ERROR", "This video is unavailable", 404, "notFound"],
    ] as const;
    for (const [status, reasonText, expectedStatus, expectedReason] of cases) {
      let caught: unknown;
      try {
        await postfetch(url, youtubeFetch({
          primaryStatus: status,
          primaryReason: reasonText,
          visionStatus: status,
          visionReason: reasonText,
        }));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PostfetchError);
      expect((caught as PostfetchError).status).toBe(expectedStatus);
      expect((caught as PostfetchError).reason).toBe(expectedReason);
    }
  });

  test("leaves bot-check errors untyped so callers can retry directly", async () => {
    let caught: unknown;
    try {
      await postfetch(url, youtubeFetch({
        primaryStatus: "LOGIN_REQUIRED",
        primaryReason: "Sign in to confirm you’re not a bot",
        visionStatus: "LOGIN_REQUIRED",
        visionReason: "Sign in to confirm you’re not a bot",
      }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(PostfetchError);
    expect((caught as Error).message).toContain("Sign in to confirm you’re not a bot");
  });

  test("reports both client failures instead of returning a blocked URL", async () => {
    await expect(postfetch(url, youtubeFetch({ videoStatus: 403, visionUnavailable: true })))
      .rejects.toThrow("YouTube stream failed: 403; visionOS HLS: Sign in required");
  });

  test("rejects a fallback without an HLS manifest", async () => {
    await expect(postfetch(url, youtubeFetch({ videoStatus: 403, missingManifest: true })))
      .rejects.toThrow("YouTube HLS manifest not found");
  });

  test("does not return a silent fallback when its audio group is missing", async () => {
    await expect(postfetch(url, youtubeFetch({ videoStatus: 403, manifest: manifest.replaceAll('GROUP-ID="aac"', 'GROUP-ID="other"') })))
      .rejects.toThrow("video with AAC audio not found");
  });

  test("does not treat MPEG-TS segments as fragmented MP4", async () => {
    await expect(postfetch(url, youtubeFetch({ videoStatus: 403, playlist: "#EXTM3U\n#EXTINF:4,\nsegment.ts" })))
      .rejects.toThrow("YouTube HLS video is not fragmented MP4");
  });

  test("honors tryMaxBytes for direct Android VR streams", async () => {
    const stub = youtubeFetch({
      audioFormats: [
        { url: "https://cdn.test/direct-audio-high.m4a", mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, contentLength: "24000000" },
        { url: "https://cdn.test/direct-audio-low.m4a", mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 48000, contentLength: "9000000" },
        { url: "https://cdn.test/direct-video-720.mp4", mimeType: 'video/mp4; codecs="avc1.4d401f"', width: 1280, contentLength: "72000000" },
        { url: "https://cdn.test/direct-video-480.mp4", mimeType: 'video/mp4; codecs="avc1.4d401f"', width: 854, contentLength: "28000000" },
      ],
    });
    const result = await postfetch(url, { ...stub, preferredWidth: 1080, tryMaxBytes: 50_000_000 });
    expect(result.items[0].url).toBe("https://cdn.test/direct-video-480.mp4");
    expect(result.items[0].audio?.url).toBe("https://cdn.test/direct-audio-low.m4a");
  });

  test("clamps a clip to the video and sizes renditions by the clip, not the whole video", async () => {
    const stub = youtubeFetch({
      audioFormats: [
        { url: "https://cdn.test/direct-audio-high.m4a", mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, contentLength: "24000000" },
        { url: "https://cdn.test/direct-audio-low.m4a", mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 48000, contentLength: "9000000" },
        { url: "https://cdn.test/direct-video-1080.mp4", mimeType: 'video/mp4; codecs="avc1.640028"', width: 1920, contentLength: "300000000" },
        { url: "https://cdn.test/direct-video-480.mp4", mimeType: 'video/mp4; codecs="avc1.4d401f"', width: 854, contentLength: "28000000" },
      ],
    });
    const withLength = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await stub.fetch(input, init);
      if (!String(input).includes("/youtubei/v1/player")) return response;
      const json = await response.json();
      json.videoDetails.lengthSeconds = "600";
      return Response.json(json);
    }) as typeof globalThis.fetch;
    const options = { fetch: withLength, preferredWidth: 1920, tryMaxBytes: 50_000_000 };

    const whole = await postfetch(url, options);
    expect(whole.items[0].url).toBe("https://cdn.test/direct-video-480.mp4");
    expect(whole.items[0].clip).toBeUndefined();

    const clipped = await postfetch(url, { ...options, clip: { start: 540, duration: 120 } });
    expect(clipped.items[0].url).toBe("https://cdn.test/direct-video-1080.mp4");
    expect(clipped.items[0].audio?.url).toBe("https://cdn.test/direct-audio-high.m4a");
    expect(clipped.items[0].clip).toEqual({ start: 540, duration: 60 });

    const pastEnd = await postfetch(url, { ...options, clip: { start: 900, duration: 60 } });
    expect(pastEnd.items[0].clip).toBeUndefined();
  });

  test("rejects malformed clips", async () => {
    for (const clip of [{ start: -1 }, { start: Number.NaN }, { start: 0, duration: 0 }]) {
      await expect(postfetch(url, { ...youtubeFetch(), clip })).rejects.toThrow("clip must have");
    }
  });

  test("honors tryMaxBytes for visionOS HLS variants and picks smallest when none fit peak bandwidth", async () => {
    const longManifest = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Original",DEFAULT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=300000,CODECS="vp09.00.20.08,mp4a.40.2",RESOLUTION=426x240,AUDIO="aac"',
      "240p.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=600000,CODECS="vp09.00.21.08,mp4a.40.2",RESOLUTION=640x360,AUDIO="aac"',
      "360p.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,CODECS="vp09.00.31.08,mp4a.40.2",RESOLUTION=1280x720,AUDIO="aac"',
      "720p.m3u8",
    ].join("\n");
    const baseFetch = youtubeFetch({ videoStatus: 403, manifest: longManifest }).fetch;
    const fetchWithDuration = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await baseFetch(input, init);
      if (String(input).includes("/youtubei/v1/player")) {
        const json = await response.json();
        if (json.videoDetails) json.videoDetails.lengthSeconds = "1500";
        return Response.json(json);
      }
      return response;
    }) as typeof globalThis.fetch;

    const fitting = await postfetch(url, { fetch: fetchWithDuration, tryMaxBytes: 120_000_000 });
    expect(fitting.items[0].url).toBe("https://cdn.test/360p.m3u8");

    const smallest = await postfetch(url, { fetch: fetchWithDuration, tryMaxBytes: 50_000_000 });
    expect(smallest.items[0].url).toBe("https://cdn.test/240p.m3u8");
  });
});
