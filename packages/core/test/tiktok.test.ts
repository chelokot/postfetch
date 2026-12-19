import { describe, expect, test } from "bun:test";
import { downloadBlob, postfetch } from "../src/index";
import { isShortlinkHost } from "../src/tiktok";

describe("tiktok url parsing", () => {
  test("treats vm and vt hosts as shortlinks to follow", () => {
    expect(isShortlinkHost("vm.tiktok.com")).toBe(true);
    expect(isShortlinkHost("vt.tiktok.com")).toBe(true);
  });

  test("leaves canonical hosts untouched", () => {
    expect(isShortlinkHost("www.tiktok.com")).toBe(false);
    expect(isShortlinkHost("m.tiktok.com")).toBe(false);
  });
});

function embedPage(id: string, videoData: object): string {
  const state = {
    source: {
      data: {
        [`/embed/v2/${id}`]: { videoData },
      },
    },
  };
  return `<script id="__FRONTITY_CONNECT_STATE__" type="application/json">${JSON.stringify(state)}</script>`;
}

function shellThenEmbed(id: string, videoData: object, requests: Array<{ url: string; userAgent: string | null }>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, userAgent: new Headers(init?.headers).get("user-agent") });
    if (url === `https://www.tiktok.com/@i/video/${id}`) {
      return new Response("<html>generic shell</html>");
    }
    if (url === `https://www.tiktok.com/embed/v2/${id}`) {
      return new Response(embedPage(id, videoData), { headers: { "set-cookie": "ttwid=test; Path=/" } });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
}

describe("tiktok page fallbacks", () => {
  test("classifies a sensitive-content shortlink with empty video as login required", async () => {
    const id = "7687401313407110407";
    const url = "https://vt.tiktok.com/ZSgonwH4F/";
    const requests: string[] = [];
    const injectedFetch = (async (input: string | URL | Request) => {
      const target = String(input);
      requests.push(target);
      if (target === url) {
        return new Response(null, {
          status: 301,
          headers: { location: `https://www.tiktok.com/@toreto20003/video/${id}?_r=1` },
        });
      }
      const hydration = {
        __DEFAULT_SCOPE__: {
          "webapp.video-detail": {
            statusCode: 0,
            itemInfo: {
              itemStruct: {
                id, desc: "", createTime: "0", video: {},
                isContentClassified: true, ContentClassificationReason: "209007",
              },
            },
          },
        },
      };
      return new Response(`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(hydration)}</script>`);
    }) as typeof fetch;

    await expect(postfetch(url, { fetch: injectedFetch })).rejects.toMatchObject({
      status: 401, reason: "loginRequired",
    });
    expect(requests.slice(0, 2)).toEqual([url, `https://www.tiktok.com/@i/video/${id}`]);
  });

  test("recovers classified shortlinks through TikTok's mobile feed API", async () => {
    const id = "7687401313407110407";
    const url = "https://vt.tiktok.com/ZSgonwH4F/";
    const injectedFetch = (async (input: string | URL | Request) => {
      const target = String(input);
      if (target === url) {
        return new Response(null, {
          status: 301,
          headers: { location: `https://www.tiktok.com/@toreto20003/video/${id}` },
        });
      }
      if (target === `https://www.tiktok.com/@i/video/${id}`) {
        return new Response(`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
          __DEFAULT_SCOPE__: {
            "webapp.video-detail": { itemInfo: { itemStruct: { id, video: {}, isContentClassified: true } } },
          },
        })}</script>`);
      }
      if (target.startsWith("https://api22-normal-c-alisg.tiktokv.com/aweme/v1/feed/")) {
        return Response.json({
          aweme_list: [
            { aweme_id: "999", desc: "Wrong", video: { play_addr: { url_list: ["https://cdn.test/wrong.mp4"] } } },
            {
              aweme_id: id,
              desc: "Classified video",
              create_time: 1700000000,
              author: { unique_id: "toreto20003", nickname: "Creator" },
              statistics: { digg_count: 10, comment_count: 2, play_count: 50, share_count: 1 },
              video: { play_addr: { url_list: ["https://cdn.test/classified.mp4"] } },
            },
          ],
        });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    const result = await postfetch(url, { fetch: injectedFetch });
    expect(result.items).toEqual([expect.objectContaining({ kind: "video", url: "https://cdn.test/classified.mp4" })]);
    expect(result.metadata).toMatchObject({
      text: "Classified video",
      author: { handle: "toreto20003", name: "Creator" },
      likeCount: 10,
      commentCount: 2,
    });
  });

  test("falls back to tikwm for classified slideshows when mobile feed fails", async () => {
    const id = "7687401313407110407";
    const injectedFetch = (async (input: string | URL | Request) => {
      const target = String(input);
      if (target === `https://www.tiktok.com/@i/video/${id}`) {
        return new Response(`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
          __DEFAULT_SCOPE__: {
            "webapp.video-detail": { itemInfo: { itemStruct: { id, video: {}, isContentClassified: true } } },
          },
        })}</script>`);
      }
      if (target.startsWith("https://api22-normal-c-alisg.tiktokv.com/")) {
        return new Response("Unavailable", { status: 503 });
      }
      if (target.startsWith("https://www.tikwm.com/api/?url=")) {
        return Response.json({
          code: 0,
          data: {
            id,
            title: "Classified slideshow",
            images: ["https://cdn.test/1.jpg", "https://cdn.test/2.jpg"],
            music: "https://cdn.test/sound.mp3",
            author: { unique_id: "slide", nickname: "Slide" },
          },
        });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    const result = await postfetch(`https://www.tiktok.com/@slide/photo/${id}`, { fetch: injectedFetch });
    expect(result.items.map((item) => item.kind)).toEqual(["image", "image", "audio"]);
    expect(result.metadata?.text).toBe("Classified slideshow");
  });

  test("does not infer a login gate from unclassified missing media", async () => {
    const hydration = {
      __DEFAULT_SCOPE__: {
        "webapp.video-detail": { itemInfo: { itemStruct: { video: {} } } },
      },
    };
    const injectedFetch = (async (_input: string | URL | Request) => new Response(
      `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(hydration)}</script>`,
    )) as typeof fetch;

    const error = await postfetch("https://www.tiktok.com/@creator/video/123", { fetch: injectedFetch }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: "TikTok media not found" });
    expect(error).not.toHaveProperty("reason");
  });

  test("keeps classified posts downloadable when media is available", async () => {
    for (const media of [
      { video: { playAddr: "https://cdn.test/main.mp4" } },
      { imagePost: { images: [{ imageURL: { urlList: ["https://cdn.test/one.jpg"] } }] } },
    ]) {
      const hydration = {
        __DEFAULT_SCOPE__: {
          "webapp.video-detail": {
            itemInfo: { itemStruct: { isContentClassified: true, ...media } },
          },
        },
      };
      const injectedFetch = (async (_input: string | URL | Request) => new Response(
        `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(hydration)}</script>`,
      )) as typeof fetch;
      const result = await postfetch("https://www.tiktok.com/@creator/video/123", { fetch: injectedFetch });
      expect(result.items).toHaveLength(1);
      expect(result.items[0]?.kind).toBe("video" in media ? "video" : "image");
    }
  });

  test("downloadBlob materializes protected media with the resolved TikTok headers", async () => {
    const id = "1122334455";
    const mediaUrl = "https://v16-webapp-prime.tiktok.com/video/main.mp4";
    const mediaBytes = new TextEncoder().encode("protected-video-bytes");
    const hydration = {
      __DEFAULT_SCOPE__: {
        "webapp.video-detail": {
          itemInfo: {
            itemStruct: {
              id,
              author: { uniqueId: "creator" },
              video: { playAddr: mediaUrl },
            },
          },
        },
      },
    };
    const injectedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `https://www.tiktok.com/@i/video/${id}`) {
        return new Response(
          `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(hydration)}</script>`,
          { headers: { "set-cookie": "tt_chain_token=secret; Path=/" } },
        );
      }
      if (url === mediaUrl) {
        const headers = new Headers(init?.headers);
        if (
          headers.get("cookie") !== "tt_chain_token=secret"
          || headers.get("referer") !== `https://www.tiktok.com/@creator/video/${id}`
        ) {
          return new Response("access denied", { status: 403 });
        }
        return new Response(mediaBytes, { headers: { "content-type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const result = await postfetch(`https://www.tiktok.com/@creator/video/${id}`, { fetch: injectedFetch });
    const [media] = result.items;
    const blob = await downloadBlob(media.url, { fetch: injectedFetch, headers: media.headers });

    expect(blob.type).toBe("video/mp4");
    expect(await blob.text()).toBe("protected-video-bytes");
  });

  test("keeps retrying generic main pages and uses the successful fingerprint for the media", async () => {
    const id = "1122334455";
    const requests: Array<{ url: string; userAgent: string | null }> = [];
    let pageRequests = 0;
    const injectedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, userAgent: new Headers(init?.headers).get("user-agent") });
      if (url !== `https://www.tiktok.com/@i/video/${id}`) {
        return new Response("", { status: 404 });
      }
      pageRequests += 1;
      if (pageRequests < 12) {
        return new Response("<html>generic shell</html>");
      }
      const hydration = {
        __DEFAULT_SCOPE__: {
          "webapp.video-detail": {
            itemInfo: {
              itemStruct: {
                id,
                author: { uniqueId: "creator" },
                video: { playAddr: "https://cdn.test/main.mp4" },
              },
            },
          },
        },
      };
      return new Response(`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(hydration)}</script>`);
    }) as typeof fetch;

    const result = await postfetch(`https://www.tiktok.com/@creator/video/${id}`, { fetch: injectedFetch });

    expect(pageRequests).toBe(12);
    expect(requests.map(({ userAgent }) => userAgent?.includes("Firefox"))).toEqual([
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
    ]);
    expect(requests.some(({ url }) => url.includes("/embed/v2/"))).toBe(false);
    expect(result.items[0]).toMatchObject({
      kind: "video",
      url: "https://cdn.test/main.mp4",
      headers: { "user-agent": requests[11]?.userAgent },
    });
  });

  test("keeps slideshow images and audio from the embed payload", async () => {
    const id = "987654321";
    const requests: Array<{ url: string; userAgent: string | null }> = [];
    const result = await postfetch(`https://www.tiktok.com/@creator/photo/${id}`, {
      fetch: shellThenEmbed(id, {
        itemInfos: {
          id,
          text: "Photo post",
          createTime: "1767225600",
          video: { urls: [], videoMeta: { duration: 0 } },
          diggCount: 1,
          commentCount: 0,
          shareCount: 0,
          playCount: 5,
          locationCreated: "UA",
        },
        authorInfos: { uniqueId: "creator", nickName: "Creator", verified: false },
        musicInfos: { musicName: "Photo sound", authorName: "Artist", playUrl: ["https://cdn.test/audio.mp3?mime_type=audio_mpeg"] },
        imagePostInfo: {
          displayImages: [
            { urlList: ["https://cdn.test/one.jpg"] },
            { urlList: ["https://cdn.test/two.jpg"] },
          ],
        },
      }, requests),
    });

    expect(result.items).toMatchObject([
      { kind: "image", url: "https://cdn.test/one.jpg" },
      { kind: "image", url: "https://cdn.test/two.jpg" },
      { kind: "audio", mime: "audio/mpeg", url: "https://cdn.test/audio.mp3?mime_type=audio_mpeg" },
    ]);
    expect(result.metadata).toMatchObject({
      text: "Photo post",
      author: { handle: "creator", name: "Creator", verified: false },
      createdAt: "2026-01-01T00:00:00.000Z",
      likeCount: 1,
      commentCount: 0,
      shareCount: 0,
      viewCount: 5,
      extra: {
        durationSeconds: 0,
        musicTitle: "Photo sound",
        musicAuthor: "Artist",
        region: "UA",
      },
    });
  });

  test("does not use the embed fallback for video posts", async () => {
    const id = "555555555";
    const requests: Array<{ url: string; userAgent: string | null }> = [];
    const result = postfetch(`https://www.tiktok.com/@creator/video/${id}`, {
      fetch: shellThenEmbed(id, {
        itemInfos: {
          id,
          text: "Watermarked fallback",
          video: { urls: ["https://v77.tiktokcdn.com/token/mps/logo/v2/main.mp4"], videoMeta: { duration: 10 } },
        },
        authorInfos: { uniqueId: "creator", nickName: "Creator", verified: false },
        musicInfos: {},
        imagePostInfo: { displayImages: [] },
      }, requests),
    });

    await expect(result).rejects.toThrow("TikTok hydration not found");
    expect(requests.some(({ url }) => url.includes("/embed/v2/"))).toBe(false);
  });

  test("recovers region-restricted posts (10231 cross_border_violation) via tikwm fallback", async () => {
    const id = "7720308859440614677";
    const url = "https://vt.tiktok.com/ZSGqeeg9B/";
    const requests: string[] = [];
    const injectedFetch = (async (input: string | URL | Request) => {
      const target = String(input);
      requests.push(target);
      if (target === url) {
        return new Response(null, {
          status: 301,
          headers: { location: `https://www.tiktok.com/@holy_larp148/video/${id}` },
        });
      }
      if (target === `https://www.tiktok.com/@i/video/${id}`) {
        return new Response(`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
          __DEFAULT_SCOPE__: {
            "webapp.video-detail": { statusCode: 10231, statusMsg: "cross_border_violation" },
          },
        })}</script>`);
      }
      if (target.startsWith("https://api22-normal-c-alisg.tiktokv.com/")) {
        return Response.json({ status_code: 0, aweme_list: [] });
      }
      if (target.startsWith("https://www.tikwm.com/api/?url=")) {
        return Response.json({
          code: 0,
          data: {
            id,
            title: "Geo-blocked video",
            play: "https://cdn.test/geo.mp4",
            duration: 9,
            author: { unique_id: "holy_larp148", nickname: "Holy_Larp" },
          },
        });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    const result = await postfetch(url, { fetch: injectedFetch });
    expect(result.items).toEqual([expect.objectContaining({ kind: "video", url: "https://cdn.test/geo.mp4" })]);
    expect(result.metadata).toMatchObject({
      text: "Geo-blocked video",
      author: { handle: "holy_larp148", name: "Holy_Larp" },
    });
    expect(requests.filter((entry) => entry === `https://www.tiktok.com/@i/video/${id}`)).toHaveLength(1);
  });

  test("maps region-restricted posts (10231) to a typed 451 error when fallbacks fail", async () => {
    const id = "7720308859440614677";
    const injectedFetch = (async (input: string | URL | Request) => {
      const target = String(input);
      if (target === `https://www.tiktok.com/@i/video/${id}`) {
        return new Response(`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
          __DEFAULT_SCOPE__: {
            "webapp.video-detail": { statusCode: 10231, statusMsg: "cross_border_violation" },
          },
        })}</script>`);
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    await expect(postfetch(`https://www.tiktok.com/@holy_larp148/video/${id}`, { fetch: injectedFetch })).rejects.toMatchObject({
      status: 451,
      reason: "unavailable",
    });
  });

  test("recovers 10204 posts via fallback and maps unrecoverable ones to notFound", async () => {
    const id = "7720308859440614678";
    const detailHtml = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
      __DEFAULT_SCOPE__: {
        "webapp.video-detail": { statusCode: 10204, statusMsg: "item doesn't exist" },
      },
    })}</script>`;

    const recovered = await postfetch(`https://www.tiktok.com/@creator/video/${id}`, {
      fetch: (async (input: string | URL | Request) => {
        const target = String(input);
        if (target === `https://www.tiktok.com/@i/video/${id}`) return new Response(detailHtml);
        if (target.startsWith("https://www.tikwm.com/api/?url=")) {
          return Response.json({
            code: 0,
            data: { id, title: "Recovered", play: "https://cdn.test/10204.mp4", author: { unique_id: "creator" } },
          });
        }
        return new Response("", { status: 404 });
      }) as typeof fetch,
    });
    expect(recovered.items[0]?.url).toBe("https://cdn.test/10204.mp4");

    await expect(
      postfetch(`https://www.tiktok.com/@creator/video/${id}`, {
        fetch: (async (input: string | URL | Request) =>
          String(input) === `https://www.tiktok.com/@i/video/${id}`
            ? new Response(detailHtml)
            : new Response("", { status: 404 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 404, reason: "notFound" });
  });

  test("maps private and unavailable TikTok detail status codes without hitting fallbacks", async () => {
    const cases = [
      { statusCode: 10216, status: 403, reason: "private" },
      { statusCode: 10222, status: 403, reason: "private" },
      { statusCode: 10221, status: 404, reason: "notFound" },
      { statusCode: 10217, status: 404, reason: "unavailable" },
    ];
    for (const entry of cases) {
      const requests: string[] = [];
      const injectedFetch = (async (input: string | URL | Request) => {
        requests.push(String(input));
        return new Response(`<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
          __DEFAULT_SCOPE__: {
            "webapp.video-detail": { statusCode: entry.statusCode, statusMsg: "" },
          },
        })}</script>`);
      }) as typeof fetch;

      await expect(
        postfetch("https://www.tiktok.com/@creator/video/123", { fetch: injectedFetch }),
      ).rejects.toMatchObject({ status: entry.status, reason: entry.reason });
      expect(requests).toEqual(["https://www.tiktok.com/@i/video/123"]);
    }
  });
});
