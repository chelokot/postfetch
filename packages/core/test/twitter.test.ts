import { describe, expect, test } from "bun:test";
import { syndicationUrl, tweetId, twitterMetadata } from "../src/twitter";
import { downloadBlob, postfetch } from "../src/index";

describe("twitter website preview images", () => {
  const id = "2109709413032546346";
  const original = "https://pbs.twimg.com/card_img/2109709414550917120/0W7U_kFN?format=jpg&name=orig";
  const image = (url: string, width = 800, height = 419) => ({ type: "IMAGE", image_value: { url, width, height } });
  const card = (binding_values: Record<string, unknown>) => ({ name: "summary_large_image", binding_values });
  async function resolve(tweet: Record<string, unknown>, tryMaxBytes?: number) {
    return postfetch(`https://x.com/morganlinton/status/${id}`, {
      tryMaxBytes,
      fetch: (async (_input, init) => init?.method === "HEAD"
        ? new Response(null, { headers: { "content-length": "4" } })
        : Response.json({ id_str: id, text: "Read https://t.co/site", ...tweet })) as typeof fetch,
    });
  }

  test("downloads one original preview from the reported card, preserving its query and link text", async () => {
    const result = await resolve({ card: card({
      photo_image_full_size_large: image(original.replace("orig", "800x419")),
      thumbnail_image_original: image(original, 2400, 2340),
      photo_image_full_size_original: image(original, 2400, 2340),
      photo_image_full_size_x_large: image(original.replace("jpg", "png"), 2048, 1997),
    }) }, 50_000_000);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id, kind: "image", role: "linkPreview", mime: "image/jpeg",
      filename: `twitter_${id}_preview.jpg`, url: original,
    });
    expect(result.metadata?.text).toBe("Read https://t.co/site");
    const bytes = Uint8Array.of(255, 216, 255, 217);
    const blob = await downloadBlob(result.items[0], { fetch: (async (url) => {
      expect(String(url)).toBe(original);
      return new Response(bytes, { headers: { "content-type": "image/jpeg" } });
    }) as typeof fetch });
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  });

  test("keeps attachments and quoted previews in display order and excludes parent previews", async () => {
    const photo = { type: "photo", media_url_https: "https://pbs.twimg.com/attachment.jpg" };
    const result = await resolve({
      mediaDetails: [photo], card: card({ summary_photo_image_original: image(original) }),
      quoted_tweet: { id_str: "90", text: "Quote", mediaDetails: [photo], card: card({ thumbnail_image: image(original) }) },
      parent: { id_str: "80", text: "Parent", card: card({ thumbnail_image: image(original) }) },
    });
    expect(result.items.map(({ id, role }) => [id, role])).toEqual([
      [id, undefined], ["90", undefined], ["90", "linkPreview"], [id, "linkPreview"],
    ]);
  });

  test("falls back to the largest valid rendition and preserves its format", async () => {
    const url = "https://pbs.twimg.com/card_img/test?format=png&name=large";
    const result = await resolve({ card: { ...card({
      photo_image_full_size_original: image("javascript:invalid"),
      thumbnail_image: image("https://pbs.twimg.com/small.jpg", 100, 100),
      summary_photo_image_large: image(url, 1200, 800),
      site_icon: image("https://pbs.twimg.com/icon.jpg", 2000, 2000),
    }), name: "summary" } });
    expect(result.items[0]).toMatchObject({ url, mime: "image/png", filename: `twitter_${id}_preview.png` });
  });

  test.each([
    null, {}, { name: "player", binding_values: { thumbnail_image: image(original) } },
    card({ site_icon: image(original) }), card({ thumbnail_image: null }),
    card({ thumbnail_image: image("not a URL") }), card({ thumbnail_image: image("file:///tmp/photo.jpg") }),
  ])("ignores missing, unsupported or malformed cards: %j", async (card) => {
    const result = await resolve({ card });
    expect(result.items).toEqual([]);
  });
});

describe("twitter url parsing", () => {
  test("extracts the status id across handle, i/, suffix and query formats", () => {
    expect(tweetId("https://x.com/i/status/2034598055668769263")).toBe("2034598055668769263");
    expect(tweetId("https://x.com/phantompain281/status/2030252928682905845")).toBe("2030252928682905845");
    expect(tweetId("https://x.com/klara_sjo/status/2036281665748717831/video/1")).toBe("2036281665748717831");
    expect(tweetId("https://x.com/NothingIsArt/status/2054224375545565681?s=20")).toBe("2054224375545565681");
    expect(tweetId("https://twitter.com/jack/statuses/20")).toBe("20");
  });

  test("rejects non-status twitter links", () => {
    expect(tweetId("https://x.com/jack")).toBeNull();
    expect(tweetId("https://x.com/home")).toBeNull();
  });
});

describe("twitter full text", () => {
  const id = "2096623134094864846";
  const quotedId = "2096255497410118075";
  const preview = "p".repeat(275);
  const fullText = `${preview}\n\nThe rest of the post, including Unicode: 世界 🌍.\n${"x".repeat(100)}`;

  async function resolve(tweet: Record<string, unknown>, fallback: () => Response | Promise<Response>) {
    const requests: string[] = [];
    const result = await postfetch(`https://x.com/IterIntellectus/status/${id}?s=20`, {
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        requests.push(url);
        if (url.startsWith("https://cdn.syndication.twimg.com/tweet-result")) {
          return Response.json({ id_str: id, ...tweet });
        }
        return fallback();
      }) as typeof fetch,
    });
    return { result, requests };
  }

  test("prefers inline note text, then full_text, then text", () => {
    expect(twitterMetadata({ text: "preview", full_text: "complete" }).text).toBe("complete");
    expect(twitterMetadata({ text: "preview", full_text: "complete", note_tweet: { text: "note" } }).text).toBe("note");
    expect(twitterMetadata({ text: "preview", note_tweet: { note_tweet_results: { result: { text: "nested note" } } } }).text).toBe("nested note");
  });

  test("expands the reported post and its unmarked quote with one lookup, preserving media and metadata", async () => {
    const { result, requests } = await resolve({
      text: preview,
      note_tweet: { id: "note-id" },
      favorite_count: 123,
      user: { screen_name: "IterIntellectus" },
      mediaDetails: [{ type: "photo", media_url_https: "https://pbs.twimg.com/image.jpg" }],
      quoted_tweet: { id_str: quotedId, text: "q".repeat(277), user: { screen_name: "nayibbukele" } },
    }, () => Response.json({ code: 200, tweet: {
      id, text: "formatted text", raw_text: { text: fullText }, likes: 999,
      quote: { id: quotedId, text: "q".repeat(558) },
    } }));
    expect(requests).toHaveLength(2);
    expect(requests[1]).toBe(`https://api.fxtwitter.com/status/${id}`);
    expect(result.metadata?.text).toBe(fullText);
    expect(result.metadata?.likeCount).toBe(123);
    expect(result.metadata?.author?.handle).toBe("IterIntellectus");
    expect(result.items[0]?.url).toBe("https://pbs.twimg.com/image.jpg?name=orig");
    if (result.platform !== "twitter") throw new Error("Expected Twitter");
    expect(result.metadata?.extra?.quotedTweet?.metadata.text).toBe("q".repeat(558));
    expect(result.metadata?.extra?.quotedTweet?.metadata.author?.handle).toBe("nayibbukele");
  });

  test("fetches a long quote directly when the outer post is short", async () => {
    const { result, requests } = await resolve({
      text: "My comment", quoted_tweet: { id_str: quotedId, text: preview },
    }, () => Response.json({ code: 200, tweet: { id: quotedId, text: fullText } }));
    expect(requests[1]).toBe(`https://api.fxtwitter.com/status/${quotedId}`);
    expect(result.metadata?.text).toBe("My comment");
    if (result.platform !== "twitter") throw new Error("Expected Twitter");
    expect(result.metadata?.extra?.quotedTweet?.metadata.text).toBe(fullText);
  });

  test.each([
    { text: "Short post" },
    { text: preview, full_text: fullText },
    { text: preview, note_tweet: { text: fullText } },
  ])("does not fetch a fallback when complete text is already available: %j", async (tweet) => {
    const { requests, result } = await resolve(tweet, () => { throw new Error("Unexpected lookup"); });
    expect(requests).toHaveLength(1);
    expect(result.metadata?.text).toBe(twitterMetadata(tweet).text);
  });

  test("uses the long-post marker even with a short preview", async () => {
    const { result } = await resolve({ text: "Short preview", note_tweet: { id: "note" } },
      () => Response.json({ code: 200, tweet: { id, text: fullText } }));
    expect(result.metadata?.text).toBe(fullText);
    expect(result.items).toEqual([]);
  });

  test.each([
    ["HTTP failure", () => new Response(null, { status: 503 })],
    ["network failure", () => { throw new Error("offline"); }],
    ["invalid JSON", () => new Response("not JSON")],
    ["invalid payload", () => Response.json(null)],
    ["API error", () => Response.json({ code: 404, tweet: { id, text: fullText } })],
    ["wrong post", () => Response.json({ code: 200, tweet: { id: "other", text: fullText } })],
    ["missing text", () => Response.json({ code: 200, tweet: { id } })],
    ["shorter text", () => Response.json({ code: 200, tweet: { id, text: "short" } })],
    ["unchanged preview", () => Response.json({ code: 200, tweet: { id, text: preview } })],
  ] as const)("preserves the syndication result on %s", async (_, fallback) => {
    const { result, requests } = await resolve({ text: preview, note_tweet: { id: "note" } }, fallback);
    expect(result.metadata?.text).toBe(preview);
    expect(result.items).toEqual([]);
    expect(requests).toHaveLength(2);
  });
});

test("preserves reply parents without adding their media", async () => {
  const result = await postfetch("https://x.com/DataWaveAU/status/1278951739878543360", {
    fetch: (async (_input: string | URL | Request) => Response.json({
      id_str: "1278951739878543360", text: "@Altimor Stop the hype",
      parent: { id_str: "1278736953836400640", text: "GPT3 writing code.",
        created_at: "2020-07-02T17:07:02.000Z", user: { name: "Flo", verified: true },
        mediaDetails: [{ type: "photo", media_url_https: "https://pbs.twimg.com/parent.jpg" }] },
    })) as typeof fetch,
  });
  if (result.platform !== "twitter") throw new Error("Expected Twitter");
  expect(result.items).toEqual([]);
  expect(result.metadata?.extra?.parentTweet).toMatchObject({
    id: "1278736953836400640", metadata: { text: "GPT3 writing code.",
      createdAt: "2020-07-02T17:07:02.000Z", author: { name: "Flo", verified: true } },
  });
  expect(twitterMetadata({ parent: { text: "Missing id" } }).extra?.parentTweet).toBeUndefined();
});

describe("twitter comments", () => {
  const id = "2097547797444911520";
  const reply = (id: string, parent = "2097547797444911520") => ({
    id, text: `Reply ${id}`, author: { screen_name: "reader", name: "Reader", verification: { verified: true } },
    replying_to: { status: parent }, created_at: "2026-09-09T05:00:00Z", likes: 5,
    media: { all: [{ type: "photo", url: "https://pbs.twimg.com/reply.jpg" }, { type: "gif", url: "https://video.twimg.com/reply.mp4" }] },
  });
  async function resolve(comments: number | undefined, pages: Array<unknown | Response>) {
    const requests: string[] = [];
    const result = await postfetch(`https://x.com/example/status/${id}`, {
      comments,
      fetch: (async (input) => {
        const url = String(input);
        if (url.includes("syndication")) return Response.json({ id_str: id, text: "Root", mediaDetails: [] });
        requests.push(url);
        const page = pages.shift();
        if (page === undefined) throw new Error("offline");
        return page instanceof Response ? page : Response.json(page);
      }) as typeof fetch,
    });
    return { result, requests };
  }

  test.each([undefined, 0, -1, 1.5, Infinity, NaN])("returns [] without a request for %s", async (limit) => {
    const { result, requests } = await resolve(limit, []);
    expect(result.comments).toEqual([]);
    expect(requests).toEqual([]);
  });

  test("caps direct replies, preserves metadata and media, and excludes nested replies", async () => {
    const { result, requests } = await resolve(2, [{ code: 200, replies: [reply("1", "other"), reply("2"), reply("2"), reply("3"), reply("4")], cursor: { bottom: "next" } }]);
    expect(result.comments.map((c) => c.id)).toEqual(["2", "3"]);
    expect(result.comments[0].metadata).toMatchObject({ text: "Reply 2", author: { handle: "reader", verified: true }, likeCount: 5 });
    expect(result.comments[0].items.map((item) => item.kind)).toEqual(["image", "video"]);
    expect(result.items).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  test("paginates, deduplicates, and accepts fewer replies than requested", async () => {
    const { result, requests } = await resolve(8, [
      { code: 200, replies: [reply("1")], cursor: { bottom: "next+=" } },
      { code: 200, replies: [reply("1"), reply("2")], cursor: {} },
    ]);
    expect(result.comments.map((c) => c.id)).toEqual(["1", "2"]);
    expect(new URL(requests[1]).searchParams.get("cursor")).toBe("next+=");
  });

  test("stops repeated cursors", async () => {
    const { result, requests } = await resolve(8, [
      { code: 200, replies: [reply("1")], cursor: { bottom: "next" } },
      { code: 200, replies: [reply("1")], cursor: { bottom: "next" } },
    ]);
    expect(result.comments).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });

  test("stops when an empty page advertises another cursor", async () => {
    const author = { screen_name: "Author" };
    const { result, requests } = await resolve(5, [
      { code: 200, author, replies: [{ ...reply("first"), author, replies: 0 }], cursor: { bottom: "next" } },
      { code: 200, replies: [], cursor: { bottom: "another" } },
    ]);
    expect(result.comments.map(({ id }) => id)).toEqual(["first"]);
    expect(requests).toHaveLength(2);
  });

  test("chooses the longest self-reply path before applying the limit", async () => {
    const author = { id: "42", screen_name: "Author" };
    const own = (id: string, parent: string, replies = 0) => ({ ...reply(id, parent), author, replies });
    const { result, requests } = await resolve(2, [
      { code: 200, status: { id, author }, replies: [
        reply("reader"), own("short", id, 1), own("short-end", "short"),
        own("wrong-parent", "reader"), own("last", "middle"),
      ], cursor: { bottom: "next" } },
      { code: 200, thread: [own("long", id, 1)], replies: [
        own("middle", "long", 1),
        { ...own("wrong-author", "last"), author: { ...author, id: "43" } },
      ] },
    ]);
    expect(result.comments.map((comment) => comment.id)).toEqual(["long", "middle"]);
    expect(result.comments[0].items).toHaveLength(2);
    expect(requests).toHaveLength(2);
  });

  test("opens an author's reply to discover continuations and returns only the available chain", async () => {
    const author = { screen_name: "Author" };
    const { result, requests } = await resolve(5, [
      { code: 200, author, replies: [reply("reader"), { ...reply("123"), author, replies: 1 }] },
      { code: 200, replies: [{ ...reply("456", "123"), author: { screen_name: "AUTHOR" }, replies: 0 }] },
    ]);
    expect(result.comments.map((comment) => comment.id)).toEqual(["123", "456"]);
    expect(requests[1]).toBe("https://api.fxtwitter.com/2/conversation/123");
  });

  test("keeps direct reply order when the author's replies are in another user's branch", async () => {
    const author = { id: "42", screen_name: "Author" };
    const { result, requests } = await resolve(2, [{ code: 200, author, replies: [
      { ...reply("own", "reader"), author, replies: 1 }, reply("reader"), reply("other"),
    ] }]);
    expect(result.comments.map((comment) => comment.id)).toEqual(["reader", "other"]);
    expect(requests).toHaveLength(1);
  });

  test.each([null, { code: 500 }, new Response("oops"), new Response(null, { status: 503 })])("returns [] on malformed or failed lookup: %j", async (page) => {
    const { result } = await resolve(5, [page]);
    expect(result.comments).toEqual([]);
    expect(result.metadata?.text).toBe("Root");
  });

  test("returns [] if a later page fails", async () => {
    const { result } = await resolve(5, [{ code: 200, replies: [reply("1")], cursor: { bottom: "next" } }]);
    expect(result.comments).toEqual([]);
  });
});

test("X reply identity is retained even without the parent payload", () => {
  expect(twitterMetadata({ text: "Reply", in_reply_to_status_id_str: "123" }).extra?.replyToId).toBe("123");
  expect(twitterMetadata({ text: "Reply", parent: { id_str: "456", text: "Parent" } }).extra?.replyToId).toBe("456");
  expect(twitterMetadata({ text: "Post" }).extra?.replyToId).toBeUndefined();
});

describe("twitter display text", () => {
  test("preserves genuine trailing links and removes only identified trailing attachments", () => {
    const link = "https://t.co/source";
    const attachment = "https://t.co/media";
    const media = { url: attachment };
    expect(twitterMetadata({ text: `source code: ${link}`, entities: { urls: [{ url: link }] } }).text).toBe(`source code: ${link}`);
    expect(twitterMetadata({ text: `source code: ${link}\n${attachment}`, entities: { media: [media] } }).text).toBe(`source code: ${link}`);
    expect(twitterMetadata({ text: `watch ${attachment}`, mediaDetails: [media] }).text).toBe("watch");
    expect(twitterMetadata({ text: `${attachment} in the middle`, entities: { media: [media] } }).text).toBe(`${attachment} in the middle`);
    expect(twitterMetadata({ text: `watch${attachment}`, mediaDetails: [media] }).text).toBe(`watch${attachment}`);
    expect(twitterMetadata({ text: `watch ${attachment} https://t.co/second \n`, entities: { media: [media, { url: "https://t.co/second" }] } }).text).toBe("watch");
    expect(twitterMetadata({ text: attachment, entities: { media: [media] } }).text).toBe("");
  });

  test("cleans complete text, quotes and parents and decodes ampersands and angle brackets", () => {
    const tweet = { id_str: "2", text: "preview", full_text: "a &lt; b &gt; c &amp; d https://t.co/media", entities: { media: [{ url: "https://t.co/media" }] } };
    const metadata = twitterMetadata({ text: "&lt;root&gt; &amp; &amp;lt;", quoted_tweet: tweet, parent: { ...tweet, full_text: undefined, note_tweet: { text: tweet.full_text } } });
    expect(metadata.text).toBe("<root> & &lt;");
    expect(metadata.extra?.quotedTweet?.metadata.text).toBe("a < b > c & d");
    expect(metadata.extra?.parentTweet?.metadata.text).toBe("a < b > c & d");
  });
});

describe("twitter tombstone fallback", () => {
  test("recovers age-restricted tweets via FxTwitter with quoted media ownership", async () => {
    const injectedFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("cdn.syndication.twimg.com")) {
        return Response.json({ __typename: "TweetTombstone" });
      }
      if (url === "https://api.fxtwitter.com/status/100") {
        return Response.json({
          code: 200,
          tweet: {
            id: "100",
            text: "Sensitive video",
            possibly_sensitive: true,
            created_timestamp: 1700000000,
            likes: 12,
            author: { screen_name: "outer", name: "Outer", verification: { verified: true }, avatar_url: "https://pbs.twimg.com/profile_images/2/outer_200x200.jpg" },
            media: {
              all: [{
                type: "video",
                variants: [
                  { content_type: "video/mp4", bitrate: 500000, url: "https://video.twimg.com/low.mp4" },
                  { content_type: "video/mp4", bitrate: 2000000, url: "https://video.twimg.com/high.mp4" },
                ],
              }],
            },
            quote: {
              id: "90",
              text: "Quoted",
              author: { screen_name: "quoted", name: "Quoted" },
              media: { all: [{ type: "photo", url: "https://pbs.twimg.com/quoted.jpg" }] },
            },
          },
        });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    const result = await postfetch("https://x.com/outer/status/100", { fetch: injectedFetch });
    expect(result.items).toEqual([
      expect.objectContaining({ id: "100", kind: "video", url: "https://video.twimg.com/high.mp4" }),
      expect.objectContaining({ id: "90", kind: "image", url: "https://pbs.twimg.com/quoted.jpg?name=orig" }),
    ]);
    expect(result.metadata).toMatchObject({
      text: "Sensitive video",
      nsfw: true,
      author: { handle: "outer", verified: true, avatar: "https://pbs.twimg.com/profile_images/2/outer_200x200.jpg" },
    });
  });

  test("falls back to VxTwitter when FxTwitter returns 404", async () => {
    const injectedFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("cdn.syndication.twimg.com")) return Response.json({ __typename: "TweetTombstone" });
      if (url === "https://api.fxtwitter.com/status/200") return new Response("", { status: 404 });
      if (url === "https://api.vxtwitter.com/Twitter/status/200") {
        return Response.json({
          tweetID: "200",
          text: "Vx post",
          user_screen_name: "vx",
          media_extended: [{ type: "image", url: "https://pbs.twimg.com/vx.jpg" }],
        });
      }
      return new Response("", { status: 404 });
    }) as typeof fetch;

    const result = await postfetch("https://x.com/vx/status/200", { fetch: injectedFetch });
    expect(result.items).toEqual([expect.objectContaining({ kind: "image", url: "https://pbs.twimg.com/vx.jpg?name=orig" })]);
    expect(result.metadata?.author?.handle).toBe("vx");
  });

  test("falls back to FxTwitter when syndication rejects with 403 and rethrows if fallbacks fail", async () => {
    const headersSeen: Array<Record<string, string>> = [];
    const recovered = await postfetch("https://x.com/outer/status/2133978001146773623", {
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("cdn.syndication.twimg.com")) {
          const h = new Headers(init?.headers);
          headersSeen.push({ origin: h.get("origin") ?? "", referer: h.get("referer") ?? "" });
          return new Response(JSON.stringify({ error: "Forbidden." }), { status: 403 });
        }
        if (url === "https://api.fxtwitter.com/status/2133978001146773623") {
          return Response.json({
            code: 200,
            tweet: {
              id: "2133978001146773623",
              text: "Recovered from 403",
              author: { screen_name: "outer", name: "Outer" },
              media: { all: [{ type: "photo", url: "https://pbs.twimg.com/recovered.jpg" }] },
            },
          });
        }
        return new Response("", { status: 404 });
      }) as typeof fetch,
    });
    expect(headersSeen).toEqual([{ origin: "https://platform.twitter.com", referer: "https://platform.twitter.com/" }]);
    expect(recovered.metadata?.text).toBe("Recovered from 403");
    expect(recovered.items[0]).toMatchObject({ kind: "image", url: "https://pbs.twimg.com/recovered.jpg?name=orig" });

    await expect(postfetch("https://x.com/outer/status/2133978001146773623", {
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("cdn.syndication.twimg.com")) {
          return new Response(JSON.stringify({ error: "Forbidden." }), { status: 403 });
        }
        return new Response("", { status: 404 });
      }) as typeof fetch,
    })).rejects.toThrow("Twitter syndication failed: 403");
  });
});

describe("twitter syndication request", () => {
  test("generates the deterministic embed challenge query parameters", () => {
    expect(syndicationUrl("20")).toBe(
      "https://cdn.syndication.twimg.com/tweet-result?id=20&lang=en&token=6dq1a2xwd9&ze8mfk=k88uky2gg23&j1ghe1=l489jzjbkh2l&pyx60j=68a70akmheav&cs3zr6=p84s16ahxl7f&fakayn=21k8d1xsh8oz&04bfdv=268jflo5t1gs&vntql1=2f8yq440qrk8",
    );
    expect(syndicationUrl("2133978001146773623")).toBe(
      "https://cdn.syndication.twimg.com/tweet-result?id=2133978001146773623&lang=en&token=568384wm57z&2wcqws=2a1g8281uodo&zmxiaa=eqcys8cxazjt&kku8k0=14bhh8znyixu&zcpvfq=44jv82wz0cdi&mta66r=56li8dlhr7eu&63ayi2=1v9y08m9h8xx",
    );
  });
});
