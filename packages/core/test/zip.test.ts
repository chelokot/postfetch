import { describe, expect, test } from "bun:test";
import { crc32, zip, zipStream } from "../src/zip";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

describe("zip", () => {
  test("computes standard IEEE CRC32 across aligned and unaligned lengths", () => {
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(encoder.encode("123456789"))).toBe(0xcbf43926);
    for (const length of [1, 7, 8, 9, 15, 16, 17, 1007]) {
      const sample = new Uint8Array(length);
      for (let i = 0; i < length; i += 1) sample[i] = (i * 37 + 11) & 0xff;
      expect(crc32(sample)).toBe(Bun.hash.crc32(sample) >>> 0);
    }
  });

  test("creates a store-mode zip with central directory entries", () => {
    const archive = zip([
      { data: encoder.encode("hello"), name: "one.txt" },
      { data: encoder.encode("world"), name: "nested/two.txt" },
    ]);
    const view = new DataView(archive.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);

    const endOffset = archive.length - 22;
    expect(view.getUint32(endOffset, true)).toBe(0x06054b50);
    expect(view.getUint16(endOffset + 10, true)).toBe(2);

    const centralOffset = view.getUint32(endOffset + 16, true);
    const firstNameLength = view.getUint16(centralOffset + 28, true);
    const firstName = archive.slice(centralOffset + 46, centralOffset + 46 + firstNameLength);
    expect(decoder.decode(firstName)).toBe("one.txt");
  });

  test("streams store-mode zip with data descriptors for stream entries and direct headers for buffers", async () => {
    const streamedPayload = encoder.encode("streamed-chunked-content-123456789");
    const stream = zipStream([
      {
        name: "streamed.txt",
        open: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(streamedPayload.subarray(0, 10));
              controller.enqueue(streamedPayload.subarray(10));
              controller.close();
            },
          }),
      },
      {
        name: "buffered.txt",
        open: async () => encoder.encode("buffered-bytes"),
      },
    ]);
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    const view = new DataView(bytes.buffer);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(view.getUint16(6, true)).toBe(0x0808); // UTF-8 + data descriptor
    const endOffset = bytes.length - 22;
    expect(view.getUint32(endOffset, true)).toBe(0x06054b50);
    expect(view.getUint16(endOffset + 10, true)).toBe(2);
    const centralOffset = view.getUint32(endOffset + 16, true);
    // Verify CRC32 recorded in the central directory matches the streamed payload.
    expect(view.getUint32(centralOffset + 16, true)).toBe(crc32(streamedPayload));
    expect(view.getUint32(centralOffset + 20, true)).toBe(streamedPayload.length);
  });

  test("zipStream prefetches upcoming entries concurrently up to concurrency limit", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const stream = zipStream(
      Array.from({ length: 6 }, (_, i) => ({
        name: `file-${i}.bin`,
        open: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 15));
          inFlight -= 1;
          return encoder.encode(`entry-${i}`);
        },
      })),
      3,
    );
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    expect(bytes.length).toBeGreaterThan(0);
    expect(maxInFlight).toBe(3);
  });
});
