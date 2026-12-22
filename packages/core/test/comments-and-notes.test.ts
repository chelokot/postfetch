import { describe, expect, test } from "bun:test";
import { postfetch } from "../src/index";

describe("comments across newly supported platforms", () => {
  test("extracts YouTube creator and top comments via InnerTube next", async () => {
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/youtubei/v1/player")) {
        return Response.json({
          playabilityStatus: { status: "OK" },
          videoDetails: { title: "Demo" },
          streamingData: { formats: [{ url: "https://cdn.test/yt.mp4", mimeType: "video/mp4", height: 720 }] },
        });
      }
      if (url === "https://cdn.test/yt.mp4") return new Response(Uint8Array.of(0), { status: 200 });
      if (url.includes("/youtubei/v1/next")) {
        const body = JSON.parse(String(init?.body));
        if (!body.continuation) {
          return Response.json({
            engagementPanels: [{
              engagementPanelSectionListRenderer: {
                panelIdentifier: "engagement-panel-comments-section",
                content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [{
                  continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "CONT_1" } } },
                }] } }] } },
              },
            }],
          });
        }
        return Response.json({
          frameworkUpdates: {
            entityBatchUpdate: {
              mutations: [
                {
                  payload: {
                    commentEntityPayload: {
                      properties: { commentId: "c1", content: { content: "Regular comment" } },
                      author: { displayName: "@viewer", avatarThumbnailUrl: "https://yt3.ggpht.com/v.jpg", isCreator: false },
                      toolbar: { likeCountNotliked: "1.2K" },
                    },
                  },
                },
                {
                  payload: {
                    commentEntityPayload: {
                      properties: { commentId: "c2", content: { content: "Pinned creator note" } },
                      author: { displayName: "@creator", avatarThumbnailUrl: "https://yt3.ggpht.com/c.jpg", isCreator: true, isVerified: true },
                      toolbar: { likeCountNotliked: "500" },
                    },
                  },
                },
              ],
            },
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const result = await postfetch("https://www.youtube.com/watch?v=dQw4w9WgXcQ", { comments: 2, fetch });
    expect(result.comments.map((c) => c.id)).toEqual(["c2", "c1"]);
    expect(result.comments[0]).toMatchObject({
      metadata: {
        text: "Pinned creator note",
        likeCount: 500,
        author: { handle: "creator", verified: true, avatar: "https://yt3.ggpht.com/c.jpg" },
      },
    });
    expect(result.comments[1]?.metadata.likeCount).toBe(1200);
  });

  test("extracts SoundCloud comments with avatars", async () => {
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://soundcloud.com/") return new Response(`<script src="https://a-v2.sndcdn.com/assets/app.js"></script>`);
      if (url.startsWith("https://a-v2.sndcdn.com/")) return new Response(`client_id:"ABCDEFGHIJKLMNOPQRSTUV"`);
      if (url.startsWith("https://api-v2.soundcloud.com/resolve")) {
        return Response.json({
          kind: "track", id: 555, title: "Beat", permalink_url: "https://soundcloud.com/a/beat",
          media: { transcodings: [{ format: { protocol: "progressive", mime_type: "audio/mpeg" }, url: "https://api-v2.soundcloud.com/media/1" }] },
        });
      }
      if (url.startsWith("https://api-v2.soundcloud.com/media/")) return Response.json({ url: "https://cdn.sc.test/a.mp3" });
      if (url.startsWith("https://api-v2.soundcloud.com/tracks/555/comments")) {
        return Response.json({
          collection: [{
            id: 99, body: "Fire drop!", created_at: "2026-12-01T10:00:00Z",
            user: { username: "dj", full_name: "DJ", avatar_url: "https://a1.sndcdn.com/av.jpg" },
          }],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const result = await postfetch("https://soundcloud.com/a/beat", { comments: 3, fetch });
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]?.metadata).toMatchObject({
      text: "Fire drop!",
      author: { handle: "dj", name: "DJ", avatar: "https://a1.sndcdn.com/av.jpg" },
    });
  });

  test("extracts LinkedIn JSON-LD comments, multi-image carousels, and text-only posts", async () => {
    const ld = {
      "@type": "SocialMediaPosting",
      "@id": "https://www.linkedin.com/feed/update/urn:li:activity:999",
      text: "Carousel post",
      image: [{ url: "https://media.licdn.com/1.jpg" }, { url: "https://media.licdn.com/2.jpg" }],
      comment: [{
        "@id": "c1",
        text: "Great insight!",
        datePublished: "2026-12-01T10:00:00Z",
        author: { name: "Jane", url: "https://www.linkedin.com/in/jane", image: { url: "https://media.licdn.com/jane.jpg" } },
      }],
    };
    const html = `<html><script type="application/ld+json">${JSON.stringify(ld)}</script></html>`;
    const fetch = (async () => new Response(html)) as unknown as typeof globalThis.fetch;

    const result = await postfetch("https://www.linkedin.com/feed/update/urn:li:activity:999", { comments: 5, fetch });
    expect(result.items.map((i) => i.url)).toEqual(["https://media.licdn.com/1.jpg", "https://media.licdn.com/2.jpg"]);
    expect(result.comments).toHaveLength(1);
    expect(result.comments[0]?.metadata).toMatchObject({
      text: "Great insight!",
      author: { handle: "jane", name: "Jane", avatar: "https://media.licdn.com/jane.jpg" },
    });

    // Text-only post resolves cleanly with items: []
    const textHtml = `<html><script type="application/ld+json">${JSON.stringify({ "@type": "SocialMediaPosting", text: "Just thoughts" })}</script></html>`;
    const textResult = await postfetch("https://www.linkedin.com/feed/update/urn:li:activity:1000", {
      fetch: (async () => new Response(textHtml)) as unknown as typeof globalThis.fetch,
    });
    expect(textResult.items).toEqual([]);
    expect(textResult.metadata?.text).toBe("Just thoughts");
  });

  test("extracts Instagram comments prioritizing post author and TikTok comments + /t/ shortlinks", async () => {
    const igHtml = `<html><script type="application/json">${JSON.stringify({
      media: {
        code: "IG1",
        user: { username: "creator" },
        video_versions: [{ url: "https://cdn.ig.test/v.mp4", width: 720 }],
        preview_comments: [
          { pk: "1", text: "Nice!", user: { username: "fan", profile_pic_url: "https://cdn.ig.test/fan.jpg" }, comment_like_count: 5 },
          { pk: "2", text: "Part 2 link in bio", user: { username: "creator", profile_pic_url: "https://cdn.ig.test/c.jpg", is_verified: true }, comment_like_count: 50 },
        ],
      },
    })}</script></html>`;
    const ig = await postfetch("https://www.instagram.com/reel/IG1/", {
      comments: 2,
      fetch: (async () => new Response(igHtml)) as unknown as typeof globalThis.fetch,
    });
    expect(ig.comments.map((c) => c.id)).toEqual(["2", "1"]);
    expect(ig.comments[0]?.metadata.author?.avatar).toBe("https://cdn.ig.test/c.jpg");

    const ttHtml = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
      __DEFAULT_SCOPE__: {
        "webapp.video-detail": {
          itemInfo: {
            itemStruct: {
              id: "777",
              author: { uniqueId: "toker" },
              video: { playAddr: "https://cdn.tt.test/v.mp4" },
            },
          },
        },
      },
    })}</script>`;
    const ttFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/t/ZT8abc")) {
        return new Response(null, { status: 302, headers: { location: "https://www.tiktok.com/@toker/video/777" } });
      }
      if (url.includes("/@i/video/777")) return new Response(ttHtml);
      if (url.includes("/api/comment/list/")) {
        return Response.json({
          comments: [{
            cid: "c77", text: "Classic", digg_count: 12, create_time: 1700000000,
            user: { unique_id: "viewer", nickname: "Viewer", avatar_thumb: { url_list: ["https://cdn.tt.test/av.jpg"] } },
          }],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    const tt = await postfetch("https://www.tiktok.com/t/ZT8abc/", { comments: 3, fetch: ttFetch });
    expect(tt.id).toBe("777");
    expect(tt.comments).toHaveLength(1);
    expect(tt.comments[0]?.metadata).toMatchObject({
      text: "Classic",
      likeCount: 12,
      author: { handle: "viewer", name: "Viewer", avatar: "https://cdn.tt.test/av.jpg" },
    });
  });
});

describe("X Community Notes and Polls", () => {
  test("parses syndication birdwatch_pivot and poll cards", async () => {
    const tweet = {
      __typename: "Tweet",
      id_str: "555",
      text: "Which language?",
      birdwatch_pivot: {
        subtitle: {
          text: "Readers added context with a source.",
          entities: [{ ref: { url: "https://example.org/fact-check" } }],
        },
      },
      card: {
        name: "poll2choice_text_only",
        binding_values: {
          choice1_label: { string_value: "TypeScript" },
          choice1_count: { string_value: "750" },
          choice2_label: { string_value: "Rust" },
          choice2_count: { string_value: "250" },
          counts_are_final: { boolean_value: true },
          end_datetime_utc: { string_value: "2026-12-20T00:00:00Z" },
        },
      },
    };
    const result = await postfetch("https://x.com/i/status/555", {
      fetch: (async () => Response.json(tweet)) as unknown as typeof globalThis.fetch,
    });
    if (result.platform !== "twitter") throw new Error("expected twitter");
    expect(result.metadata?.extra?.communityNote).toEqual({
      text: "Readers added context with a source.",
      urls: ["https://example.org/fact-check"],
    });
    expect(result.metadata?.extra?.poll).toEqual({
      choices: [
        { label: "TypeScript", count: 750, percentage: 75 },
        { label: "Rust", count: 250, percentage: 25 },
      ],
      totalVotes: 1000,
      ended: true,
      endsAt: "2026-12-20T00:00:00.000Z",
    });
  });

  test("parses FxTwitter community_note and poll on fallback", async () => {
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("syndication")) return Response.json({ __typename: "TweetTombstone" });
      if (url.includes("api.fxtwitter.com")) {
        return Response.json({
          code: 200,
          tweet: {
            id: "777",
            text: "Poll tweet",
            community_note: {
              text: "Actually this is from 2021.",
              entities: { entity: { ref: { url: "https://example.org/source" } } },
            },
            poll: {
              choices: [
                { label: "Yes", count: 60, percentage: 60 },
                { label: "No", count: 40, percentage: 40 },
              ],
              total_votes: 100,
              ended: false,
            },
          },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const result = await postfetch("https://x.com/i/status/777", { fetch });
    if (result.platform !== "twitter") throw new Error("expected twitter");
    expect(result.metadata?.extra?.communityNote).toEqual({
      text: "Actually this is from 2021.",
      urls: ["https://example.org/source"],
    });
    expect(result.metadata?.extra?.poll).toEqual({
      choices: [
        { label: "Yes", count: 60, percentage: 60 },
        { label: "No", count: 40, percentage: 40 },
      ],
      totalVotes: 100,
      ended: false,
    });
  });
});
