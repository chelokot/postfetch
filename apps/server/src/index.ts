import { PostfetchError, postfetch, toResponse } from "@postfetch/core";

const port = Number(Bun.env.PORT ?? 3040);
const MAX_BODY_BYTES = 4096;

Bun.serve({
  idleTimeout: 120,
  port,
  async fetch(request) {
    try {
      const requestUrl = new URL(request.url);
      if (requestUrl.pathname === "/health" && (request.method === "GET" || request.method === "HEAD")) {
        return new Response("ok\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      const { url, preferredWidth, tryMaxBytes } = await readInput(request, requestUrl);
      const signal = request.signal;
      const result = await postfetch(url, { preferredWidth, signal, tryMaxBytes });
      return await toResponse(result, { signal });
    } catch (error) {
      const status = error instanceof PostfetchError ? error.status : 500;
      const message = error instanceof Error ? error.message : "unknown error";
      return new Response(`${message}\n`, { headers: { "content-type": "text/plain; charset=utf-8" }, status });
    }
  },
});

console.info(`http://localhost:${port}/?url=`);

async function readInput(request: Request, requestUrl: URL): Promise<{ preferredWidth?: number; tryMaxBytes?: number; url: string }> {
  const fromQuery = requestUrl.searchParams.get("url");
  const body = fromQuery !== null || request.method === "GET" || request.method === "HEAD"
    ? null
    : await readBoundedText(request, MAX_BODY_BYTES);
  const raw = fromQuery ?? body;
  if (!raw || raw.trim().length === 0) {
    throw new PostfetchError(400, "pass ?url= or POST a URL");
  }
  return {
    preferredWidth: positiveInt(requestUrl.searchParams.get("width")),
    tryMaxBytes: positiveInt(requestUrl.searchParams.get("tryMaxBytes")),
    url: raw.trim(),
  };
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new PostfetchError(413, "request body too large");
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new PostfetchError(413, "request body too large");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function positiveInt(value: string | null): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}
