import { describe, expect, test } from "bun:test";
import { archive, download, downloadBlob, type MediaItem } from "../src/index";

const item: MediaItem = {
  url: "https://cdn.test/image.jpg", headers: { "x-media": "required" },
  filename: "image.jpg", id: "x", kind: "image", mime: "image/jpeg", platform: "twitter",
};
const interrupted = new TypeError("error reading a body from connection");

function brokenResponse(): Response {
  let pulls = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls++ === 0) controller.enqueue(Uint8Array.of(99));
      else controller.error(interrupted);
    },
  }));
}

describe("buffered download retries", () => {
  for (const input of [item.url, item]) {
    test(`restarts an interrupted ${typeof input === "string" ? "URL" : "media item"} Blob without keeping partial bytes`, async () => {
      let calls = 0;
      const signals: (AbortSignal | null | undefined)[] = [];
      const fetch = (async (_input, init) => {
        expect(new Headers(init?.headers).get("x-media")).toBe("required");
        signals.push(init?.signal);
        if (++calls === 1) return brokenResponse();
        return new Response(Uint8Array.of(1, 2, 3), { headers: { "content-type": "image/jpeg" } });
      }) as typeof globalThis.fetch;
      const blob = await downloadBlob(input, { fetch, headers: item.headers });
      expect(new Uint8Array(await blob.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3));
      expect(blob.type).toBe("image/jpeg");
      expect(calls).toBe(2);
      expect(signals[0]).toBeInstanceOf(AbortSignal);
      expect(signals[1]).not.toBe(signals[0]);
    });
  }

  test("retries archive body reads", async () => {
    let calls = 0;
    const fetch = (async (_input: string | URL | Request) => ++calls === 1 ? brokenResponse() : new Response(Uint8Array.of(1, 2, 3))) as typeof globalThis.fetch;
    const result = await archive({ platform: "twitter", id: "x", comments: [], items: [item], archiveFilename: "x.zip" }, { fetch });
    // The local ZIP entry contains only the successful transfer's payload.
    const view = new DataView(result.bytes.buffer);
    const offset = 30 + view.getUint16(26, true) + view.getUint16(28, true);
    expect(result.bytes.subarray(offset, offset + 3)).toEqual(Uint8Array.of(1, 2, 3));
    expect(view.getUint32(18, true)).toBe(3);
    expect(calls).toBe(2);
  });

  test("stops after three interrupted bodies and preserves the last error", async () => {
    let calls = 0;
    const fetch = (async (_input: string | URL | Request) => { calls++; return brokenResponse(); }) as typeof globalThis.fetch;
    await expect(downloadBlob(item, { fetch })).rejects.toBe(interrupted);
    expect(calls).toBe(3);
  });

  for (const [status, attempts] of [[403, 1], [503, 3]]) {
    test(`does not add body retries to HTTP ${status}`, async () => {
      let calls = 0;
      const fetch = (async (_input: string | URL | Request) => { calls++; return new Response("unavailable", { status }); }) as typeof globalThis.fetch;
      await expect(downloadBlob(item, { fetch })).rejects.toMatchObject({ status: 502, message: `download failed: ${status}` });
      expect(calls).toBe(attempts);
    });
  }

  test("does not retry an empty response with no body", async () => {
    let calls = 0;
    const fetch = (async (_input: string | URL | Request) => { calls++; return new Response(null, { status: 204 }); }) as typeof globalThis.fetch;
    await expect(downloadBlob(item, { fetch })).rejects.toMatchObject({ status: 502, message: "download failed: 204" });
    expect(calls).toBe(1);
  });

  test("does not restart exhausted connection retries", async () => {
    let calls = 0;
    const fetch = (async (_input: string | URL | Request): Promise<Response> => { calls++; throw interrupted; }) as typeof globalThis.fetch;
    await expect(downloadBlob(item, { fetch })).rejects.toBe(interrupted);
    expect(calls).toBe(3);
  });

  test("keeps plain download responses streaming", async () => {
    let calls = 0;
    const fetch = (async (_input: string | URL | Request) => { calls++; return brokenResponse(); }) as typeof globalThis.fetch;
    const response = await download(item, { fetch });
    await expect(response.arrayBuffer()).rejects.toBe(interrupted);
    expect(calls).toBe(1);
  });

  test("fetches googlevideo videoplayback streams in 8 MiB query ranges while preserving signed params", async () => {
    const requested: string[] = [];
    const total = 8 * 1024 * 1024 + 5;
    const signedUrl = `https://rr1---sn-test.googlevideo.com/videoplayback?expire=1&clen=${total}&sparams=expire%2Cclen&sig=abc`;
    const ytItem: MediaItem = {
      ...item,
      platform: "youtube",
      url: signedUrl,
    };
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith("&range=0-8388607")) return new Response(Uint8Array.of(10, 20));
      if (url.endsWith("&range=8388608-8388612")) return new Response(Uint8Array.of(30, 40, 50));
      throw new Error(`Unexpected range URL ${url}`);
    }) as typeof globalThis.fetch;
    const result = await archive({ platform: "youtube", id: "yt", comments: [], items: [ytItem], archiveFilename: "yt.zip" }, { fetch });
    expect(requested).toEqual([
      `${signedUrl}&range=0-8388607`,
      `${signedUrl}&range=8388608-8388612`,
    ]);
    const view = new DataView(result.bytes.buffer);
    const offset = 30 + view.getUint16(26, true) + view.getUint16(28, true);
    expect(result.bytes.subarray(offset, offset + 5)).toEqual(Uint8Array.of(10, 20, 30, 40, 50));
  });

  test("aborts in-flight downloads when caller AbortSignal fires", async () => {
    const controller = new AbortController();
    const fetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      controller.abort(new Error("client disconnected"));
      throw init?.signal?.reason ?? new Error("aborted");
    }) as typeof globalThis.fetch;
    await expect(download(item, { fetch, signal: controller.signal })).rejects.toThrow("client disconnected");
  });

  test("downloads large Range-capable files in parallel chunks for both download() and downloadBlob()", async () => {
    const total = 7 * 1024 * 1024; // 7 MiB -> 2 MiB initial + 3 remaining chunks
    const payload = new Uint8Array(total);
    for (let i = 0; i < total; i += 4096) payload[i] = (i >>> 12) & 0xff;
    payload[total - 1] = 0xab;

    let inFlight = 0;
    let maxInFlight = 0;
    const ranges: string[] = [];
    const rangeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      if (!range) return new Response(payload);
      ranges.push(range);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      const match = range.match(/bytes=(\d+)-(\d+)/)!;
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), total - 1);
      const slice = payload.subarray(start, end + 1);
      return new Response(new Uint8Array(slice), {
        status: 206,
        headers: {
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${start}-${end}/${total}`,
          "content-type": "video/mp4",
        },
      });
    }) as typeof globalThis.fetch;

    const streamed = await download(item, { concurrency: 3, fetch: rangeFetch });
    expect(streamed.headers.get("content-length")).toBe(String(total));
    const streamedBytes = new Uint8Array(await streamed.arrayBuffer());
    expect(streamedBytes.byteLength).toBe(total);
    expect(streamedBytes[0]).toBe(payload[0]);
    expect(streamedBytes[total - 1]).toBe(0xab);
    expect(maxInFlight).toBeGreaterThan(1);

    inFlight = 0;
    maxInFlight = 0;
    const blob = await downloadBlob(item, { concurrency: 3, fetch: rangeFetch });
    expect(blob.type).toBe("video/mp4");
    const blobBytes = new Uint8Array(await blob.arrayBuffer());
    expect(blobBytes.byteLength).toBe(total);
    expect(blobBytes[total - 1]).toBe(0xab);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  test("falls back to plain GET when Range probe returns 416", async () => {
    let calls = 0;
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      if (new Headers(init?.headers).has("range")) {
        return new Response(null, { status: 416 });
      }
      return new Response(Uint8Array.of(7, 8, 9), { headers: { "content-type": "image/jpeg" } });
    }) as typeof globalThis.fetch;
    const blob = await downloadBlob(item, { fetch });
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(Uint8Array.of(7, 8, 9));
    expect(calls).toBe(2);
  });

  test("validates concurrency option and bounds archive() concurrency", async () => {
    await expect(download(item, { concurrency: 0 })).rejects.toMatchObject({ status: 400 });
    let inFlight = 0;
    let maxInFlight = 0;
    const fetch = (async (_input: string | URL | Request) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return new Response(Uint8Array.of(1, 2));
    }) as typeof globalThis.fetch;
    const items = Array.from({ length: 8 }, (_, i) => ({ ...item, filename: `f${i}.jpg`, url: `https://cdn.test/f${i}.jpg` }));
    await archive({ archiveFilename: "a.zip", comments: [], id: "x", items, platform: "twitter" }, { concurrency: 2, fetch });
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });
});
