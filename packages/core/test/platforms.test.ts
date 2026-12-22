import { describe, expect, test } from "bun:test";
import { detect, postfetch } from "../src/index";

describe("new platforms detection", () => {
  test("detects Bluesky, Twitch, Coub, Vimeo, Streamable, RedGifs, and Imgur URLs", () => {
    expect(detect("https://bsky.app/profile/alice.bsky.social/post/3abc")).toBe("bluesky");
    expect(detect("https://clips.twitch.tv/FunnyClipSlug")).toBe("twitch");
    expect(detect("https://www.twitch.tv/shroud/clip/FunnyClipSlug")).toBe("twitch");
    expect(detect("https://coub.com/view/3abc")).toBe("coub");
    expect(detect("https://vimeo.com/76979871")).toBe("vimeo");
    expect(detect("https://player.vimeo.com/video/76979871")).toBe("vimeo");
    expect(detect("https://streamable.com/abc123")).toBe("streamable");
    expect(detect("https://www.redgifs.com/watch/coolvideo")).toBe("redgifs");
    expect(detect("https://imgur.com/a/abc123")).toBe("imgur");
    expect(detect("https://i.imgur.com/abc123.gifv")).toBe("imgur");
    expect(() => detect("https://vk.com/clip-1_2")).toThrow();
    expect(() => detect("https://t.me/channel/123")).toThrow();
  });
});

describe("Bluesky resolver", () => {
  test("resolves images, quoted post, author avatar, and prefers author self-thread comments", async () => {
    const did = "did:plc:alice123";
    const rootUri = `at://${did}/app.bsky.feed.post/3root`;
    const thread = {
      thread: {
        $type: "app.bsky.feed.defs#threadViewPost",
        post: {
          uri: rootUri,
          author: { did, handle: "alice.bsky.social", displayName: "Alice", avatar: "https://cdn.bsky.app/alice.jpg" },
          record: { text: "Main post", createdAt: "2026-12-01T10:00:00Z" },
          likeCount: 42,
          replyCount: 2,
          repostCount: 5,
          quoteCount: 1,
          embed: {
            $type: "app.bsky.embed.recordWithMedia#view",
            media: {
              $type: "app.bsky.embed.images#view",
              images: [{ fullsize: "https://cdn.bsky.app/img1.jpg" }],
            },
            record: {
              record: {
                $type: "app.bsky.embed.record#viewRecord",
                uri: "at://did:plc:bob/app.bsky.feed.post/3quoted",
                author: { handle: "bob.bsky.social", displayName: "Bob", avatar: "https://cdn.bsky.app/bob.jpg" },
                value: { text: "Quoted thought", createdAt: "2026-12-01T09:00:00Z" },
                embeds: [{ $type: "app.bsky.embed.images#view", images: [{ fullsize: "https://cdn.bsky.app/q1.png" }] }],
              },
            },
          },
        },
        replies: [
          {
            post: {
              uri: `at://did:plc:other/app.bsky.feed.post/3other`,
              author: { did: "did:plc:other", handle: "other.bsky.social", displayName: "Other" },
              record: { text: "Random reply", createdAt: "2026-12-01T10:05:00Z" },
            },
          },
          {
            post: {
              uri: `at://${did}/app.bsky.feed.post/3self1`,
              author: { did, handle: "alice.bsky.social", displayName: "Alice", avatar: "https://cdn.bsky.app/alice.jpg" },
              record: { text: "Follow-up 1", createdAt: "2026-12-01T10:01:00Z" },
            },
            replies: [
              {
                post: {
                  uri: `at://${did}/app.bsky.feed.post/3self2`,
                  author: { did, handle: "alice.bsky.social", displayName: "Alice", avatar: "https://cdn.bsky.app/alice.jpg" },
                  record: { text: "Follow-up 2", createdAt: "2026-12-01T10:02:00Z" },
                },
              },
            ],
          },
        ],
      },
    };
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("resolveHandle")) return Response.json({ did });
      if (url.includes("getPostThread")) return Response.json(thread);
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const result = await postfetch("https://bsky.app/profile/alice.bsky.social/post/3root", { comments: 5, fetch });
    expect(result.platform).toBe("bluesky");
    expect(result.items.map((i) => i.url)).toEqual(["https://cdn.bsky.app/img1.jpg", "https://cdn.bsky.app/q1.png"]);
    expect(result.metadata).toMatchObject({
      text: "Main post",
      author: { handle: "alice.bsky.social", name: "Alice", avatar: "https://cdn.bsky.app/alice.jpg" },
      likeCount: 42,
      extra: { quoteCount: 1, quotedPost: { id: "3quoted", metadata: { text: "Quoted thought" } } },
    });
    expect(result.comments.map((c) => c.id)).toEqual(["3self1", "3self2"]);
    expect(result.comments[0]?.metadata.author?.avatar).toBe("https://cdn.bsky.app/alice.jpg");
  });
});

describe("Twitch Clips resolver", () => {
  test("resolves signed MP4 qualities with preferredWidth and tryMaxBytes", async () => {
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "HEAD") {
        const bytes = url.includes("1080") ? 60_000_000 : 18_000_000;
        return new Response(null, { headers: { "content-length": String(bytes) } });
      }
      if (url === "https://gql.twitch.tv/gql") {
        return Response.json({
          data: {
            clip: {
              id: "1",
              slug: "EpicClip",
              title: "Insane Clutch",
              viewCount: 9001,
              createdAt: "2026-12-01T12:00:00Z",
              durationSeconds: 30,
              broadcaster: { login: "shroud", displayName: "shroud" },
              game: { name: "Counter-Strike 2" },
              videoQualities: [
                { quality: "1080", sourceURL: "https://clips-media.twitch.tv/1080.mp4" },
                { quality: "480", sourceURL: "https://clips-media.twitch.tv/480.mp4" },
              ],
              playbackAccessToken: { signature: "sig123", value: '{"clip_uri":"x"}' },
            },
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const result = await postfetch("https://clips.twitch.tv/EpicClip", { fetch, preferredWidth: 1920, tryMaxBytes: 30_000_000 });
    expect(result.platform).toBe("twitch");
    expect(result.items[0]?.url).toContain("480.mp4?sig=sig123&token=");
    expect(result.metadata).toMatchObject({
      title: "Insane Clutch",
      viewCount: 9001,
      extra: { broadcaster: "shroud", game: "Counter-Strike 2", durationSeconds: 30 },
    });
  });
});

describe("Coub, Vimeo, Streamable, RedGifs, and Imgur resolvers", () => {
  test("resolves Coub muxed share MP4", async () => {
    const fetch = (async () => Response.json({
      title: "Loop",
      duration: 8.5,
      likes_count: 100,
      views_count: 5000,
      channel: { permalink: "creator", title: "Creator" },
      file_versions: { share: { default: "https://cdn.coub.com/share.mp4" } },
    })) as unknown as typeof globalThis.fetch;

    const result = await postfetch("https://coub.com/view/3xyz", { fetch });
    expect(result.platform).toBe("coub");
    expect(result.items[0]?.url).toBe("https://cdn.coub.com/share.mp4");
  });

  test("resolves Vimeo progressive MP4 and forwards unlisted hash", async () => {
    let requested = "";
    const fetch = (async (input: string | URL | Request) => {
      requested = String(input);
      return Response.json({
        video: { title: "Demo", duration: 62, owner: { name: "Vimeo" } },
        request: {
          files: {
            progressive: [
              { width: 640, url: "https://cdn.vimeo.test/360p.mp4" },
              { width: 1280, url: "https://cdn.vimeo.test/720p.mp4" },
            ],
          },
        },
      });
    }) as typeof globalThis.fetch;

    const result = await postfetch("https://vimeo.com/76979871/abcdef1234", { fetch, preferredWidth: 720 });
    expect(requested).toBe("https://player.vimeo.com/video/76979871/config?h=abcdef1234");
    expect(result.platform).toBe("vimeo");
    expect(result.items[0]?.url).toBe("https://cdn.vimeo.test/360p.mp4");

    // Falls back to player HTML window.playerConfig on /config 403, honors tryMaxBytes on HLS, and rejects DRM-only streams
    const htmlFallbackFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/config")) return new Response("forbidden", { status: 403 });
      if (url.includes("player.vimeo.com/video/22439234")) {
        const cfg = {
          video: { title: "The Mountain", duration: 100, owner: { name: "TSO" } },
          request: { files: { hls: { default_cdn: "ak", cdns: { ak: { avc_url: "https://cdn.vimeo.test/master.m3u8" } } } } },
        };
        return new Response(`<html><script>window.playerConfig = ${JSON.stringify(cfg)};</script></html>`);
      }
      if (url === "https://cdn.vimeo.test/master.m3u8") {
        return new Response([
          "#EXTM3U",
          "#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1280x720",
          "720p.m3u8",
          "#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=640x360",
          "360p.m3u8",
        ].join("\n"));
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    const hlsRes = await postfetch("https://vimeo.com/22439234", { fetch: htmlFallbackFetch, tryMaxBytes: 40_000_000 });
    expect(hlsRes.items[0]?.url).toBe("https://cdn.vimeo.test/360p.m3u8");

    const drmFetch = (async () => Response.json({
      video: { title: "DRM" },
      request: { files: { hls: { default_cdn: "ak", cdns: { ak: { avc_url: "https://cdn.vimeo.test/v2/playlist/drm/cbcs/playlist.m3u8" } } } } },
    })) as unknown as typeof globalThis.fetch;
    await expect(postfetch("https://vimeo.com/76979871", { fetch: drmFetch })).rejects.toThrow(/DRM/i);
  });

  test("resolves Streamable and honors tryMaxBytes using manifest sizes without HEAD", async () => {
    let headCalled = false;
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "HEAD") headCalled = true;
      return Response.json({
        title: "Clip",
        files: {
          mp4: { url: "//cdn.streamable.com/hd.mp4", width: 1280, size: 60_000_000, duration: 15 },
          "mp4-mobile": { url: "//cdn.streamable.com/sd.mp4", width: 640, size: 10_000_000, duration: 15 },
        },
      });
    }) as typeof globalThis.fetch;

    const result = await postfetch("https://streamable.com/moo", { fetch, tryMaxBytes: 25_000_000 });
    expect(result.platform).toBe("streamable");
    expect(result.items[0]?.url).toBe("https://cdn.streamable.com/sd.mp4");
    expect(headCalled).toBe(false);

    const legacyFetch = (async () => Response.json({
      title: "Legacy",
      files: {
        mp4: { url: "https:https://cdn.streamable.com/legacy.mp4", width: 852, size: 0, duration: 0 },
      },
    })) as unknown as typeof globalThis.fetch;
    const legacy = await postfetch("https://streamable.com/moo", { fetch: legacyFetch });
    expect(legacy.items[0]?.url).toBe("https://cdn.streamable.com/legacy.mp4");
    expect(legacy.metadata?.extra).toBeUndefined();
  });

  test("resolves RedGifs with cached temporary token and HD/SD selection", async () => {
    let authCalls = 0;
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/auth/temporary")) {
        authCalls += 1;
        return Response.json({ token: "jwt-token" });
      }
      if (url.includes("/v2/gifs/")) {
        return Response.json({
          gif: {
            userName: "creator",
            description: "Clip",
            duration: 12,
            likes: 55,
            views: 1000,
            tags: ["demo"],
            urls: { hd: "https://cdn.redgifs.com/hd.mp4", sd: "https://cdn.redgifs.com/sd.mp4" },
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const first = await postfetch("https://www.redgifs.com/watch/CoolClip", { fetch });
    const second = await postfetch("https://redgifs.com/ifr/CoolClip", { fetch, preferredWidth: 360 });
    expect(first.items[0]?.url).toBe("https://cdn.redgifs.com/hd.mp4");
    expect(second.items[0]?.url).toBe("https://cdn.redgifs.com/sd.mp4");
    expect(authCalls).toBe(1);
  });

  test("resolves Imgur direct .gifv without network calls and multi-item albums via API", async () => {
    const direct = await postfetch("https://i.imgur.com/abc123.gifv", {
      fetch: (async () => { throw new Error("should not fetch"); }) as unknown as typeof globalThis.fetch,
    });
    expect(direct.platform).toBe("imgur");
    expect(direct.items[0]).toMatchObject({ kind: "video", mime: "video/mp4", url: "https://i.imgur.com/abc123.mp4" });

    const albumFetch = (async () => Response.json({
      title: "Album",
      account: { username: "poster" },
      media: [
        { id: "m1", type: "image", mime_type: "image/jpeg", url: "https://i.imgur.com/m1.jpg" },
        { id: "m2", type: "video", mime_type: "video/mp4", url: "https://i.imgur.com/m2.mp4" },
      ],
    })) as unknown as typeof globalThis.fetch;
    const album = await postfetch("https://imgur.com/a/xyz99", { fetch: albumFetch });
    expect(album.items.map((i) => [i.kind, i.url])).toEqual([
      ["image", "https://i.imgur.com/m1.jpg"],
      ["video", "https://i.imgur.com/m2.mp4"],
    ]);
  });

  test("auto-resolves external RedGifs links embedded in Reddit posts", async () => {
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("access_token")) return Response.json({ access_token: "tok" });
      if (url.includes("oauth.reddit.com/comments/")) {
        return Response.json([{
          data: {
            children: [{
              data: { id: "r1", title: "External", is_self: false, url_overridden_by_dest: "https://www.redgifs.com/watch/coolgif" },
            }],
          },
        }]);
      }
      if (url.includes("redgifs.com/v2/auth/temporary")) return Response.json({ token: "rg" });
      if (url.includes("redgifs.com/v2/gifs/coolgif")) {
        return Response.json({ gif: { urls: { hd: "https://cdn.redgifs.com/cool.mp4" } } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const result = await postfetch("https://www.reddit.com/r/gifs/comments/r1/ext/", { fetch });
    expect(result.platform).toBe("reddit");
    expect(result.items[0]).toMatchObject({ kind: "video", url: "https://cdn.redgifs.com/cool.mp4" });
  });
});
