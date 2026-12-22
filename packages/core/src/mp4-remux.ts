import { childBoxes, findBox, parseBoxes, readU32 } from "./isobmff";

const DEFAULT_PROCESS_TIMEOUT_MS = 120_000;

type CommandResult = {
  stderr: string;
  stdout: string;
  success: boolean;
};

export type PreparedMp4 = {
  bytes: Uint8Array;
  duration: number;
  height: number;
  thumbnail: Uint8Array;
  width: number;
};

export type Mp4RemuxRuntime = {
  makeTempDir(prefix: string): Promise<string>;
  readFile(path: string): Promise<Uint8Array>;
  removeDir(path: string): Promise<void>;
  run(command: string, args: string[], signal?: AbortSignal): Promise<CommandResult>;
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
};

/**
 * Normalize an MP4, extract a Telegram-compatible JPEG thumbnail, and calculate
 * the presentation dimensions and duration. Encoded media is left untouched;
 * FFmpeg remuxes the container and extracts the thumbnail in a single pass, and
 * duration/dimensions are read directly from the MP4 `moov` box (falling back
 * to FFprobe only when the header omits them).
 */
export async function prepareMp4(
  bytes: Uint8Array,
  ffmpegPath = "ffmpeg",
  ffprobePath = "ffprobe",
  runtime?: Mp4RemuxRuntime,
  signal?: AbortSignal,
): Promise<PreparedMp4 | null> {
  let directory: string | undefined;
  let io: Mp4RemuxRuntime | undefined;
  try {
    io = runtime ?? (await nodeRuntime());
    directory = await io.makeTempDir("postfetch-remux-");
    const inputPath = `${directory}/input.mp4`;
    const outputPath = `${directory}/output.mp4`;
    const thumbnailPath = `${directory}/thumbnail.jpg`;
    await io.writeFile(inputPath, bytes);
    const result = await io.run(
      ffmpegPath,
      [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        inputPath,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-avoid_negative_ts",
        "make_zero",
        "-use_editlist",
        "0",
        outputPath,
        "-map",
        "0:v:0",
        "-frames:v",
        "1",
        "-vf",
        "scale=320:320:force_original_aspect_ratio=decrease",
        "-c:v",
        "mjpeg",
        "-q:v",
        "5",
        thumbnailPath,
      ],
      signal,
    );
    if (!result.success) {
      return null;
    }
    const [output, thumbnail] = await Promise.all([io.readFile(outputPath), io.readFile(thumbnailPath)]);
    if (output.length === 0 || !validThumbnail(thumbnail)) {
      return null;
    }
    let metadata = parseMp4MoovMetadata(output);
    if (!metadata) {
      const probe = await io.run(
        ffprobePath,
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=width,height,duration:stream_side_data=rotation:format=duration",
          "-of",
          "json",
          outputPath,
        ],
        signal,
      );
      if (!probe.success) {
        return null;
      }
      metadata = parseVideoMetadata(probe.stdout);
    }
    return metadata ? { bytes: output, thumbnail, ...metadata } : null;
  } catch {
    return null;
  } finally {
    if (directory && io) {
      await io.removeDir(directory).catch(() => undefined);
    }
  }
}

export function parseMp4MoovMetadata(bytes: Uint8Array): Pick<PreparedMp4, "duration" | "height" | "width"> | null {
  try {
    const top = parseBoxes(bytes);
    const moov = findBox(top, "moov");
    if (!moov) return null;
    const moovChildren = childBoxes(bytes, moov);
    const mvhd = findBox(moovChildren, "mvhd");
    if (!mvhd) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const mvhdVersion = bytes[mvhd.dataStart];
    const timescale = mvhdVersion === 1
      ? readU32(bytes, mvhd.dataStart + 20)
      : readU32(bytes, mvhd.dataStart + 12);
    const rawDuration = mvhdVersion === 1
      ? Number(view.getBigUint64(mvhd.dataStart + 24))
      : readU32(bytes, mvhd.dataStart + 16);
    if (!(timescale > 0 && rawDuration > 0 && Number.isFinite(rawDuration))) {
      return null;
    }
    for (const trak of moovChildren) {
      if (trak.type !== "trak") continue;
      const trakChildren = childBoxes(bytes, trak);
      const mdia = findBox(trakChildren, "mdia");
      const hdlr = mdia ? findBox(childBoxes(bytes, mdia), "hdlr") : undefined;
      if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
      const handler = String.fromCharCode(
        bytes[hdlr.dataStart + 8],
        bytes[hdlr.dataStart + 9],
        bytes[hdlr.dataStart + 10],
        bytes[hdlr.dataStart + 11],
      );
      if (handler !== "vide") continue;
      const tkhd = findBox(trakChildren, "tkhd");
      if (!tkhd || tkhd.end - tkhd.dataStart < 80) continue;
      let width = Math.round(readU32(bytes, tkhd.end - 8) / 65536);
      let height = Math.round(readU32(bytes, tkhd.end - 4) / 65536);
      if (!(width > 0 && height > 0)) continue;
      const matrixAt = tkhd.end - 44;
      const a = view.getInt32(matrixAt);
      const b = view.getInt32(matrixAt + 4);
      const c = view.getInt32(matrixAt + 12);
      const d = view.getInt32(matrixAt + 16);
      if (a === 0 && d === 0 && b !== 0 && c !== 0) {
        [width, height] = [height, width];
      }
      return {
        duration: Math.ceil(rawDuration / timescale),
        height,
        width,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function validThumbnail(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes.length < 200_000 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9
  );
}

function parseVideoMetadata(value: string): Pick<PreparedMp4, "duration" | "height" | "width"> | null {
  const parsed = JSON.parse(value) as {
    format?: { duration?: string };
    streams?: Array<{
      duration?: string;
      height?: number;
      side_data_list?: Array<{ rotation?: number }>;
      width?: number;
    }>;
  };
  const stream = parsed.streams?.[0];
  const duration = Number(parsed.format?.duration ?? stream?.duration);
  const width = stream?.width ?? 0;
  const height = stream?.height ?? 0;
  if (!stream || !(duration > 0 && Number.isFinite(duration) && width > 0 && height > 0)) {
    return null;
  }
  const rotation = stream.side_data_list?.find((item) => item.rotation !== undefined)?.rotation ?? 0;
  const sideways = Math.abs(rotation) % 180 === 90;
  return {
    duration: Math.ceil(duration),
    height: sideways ? width : height,
    width: sideways ? height : width,
  };
}

// Deno, Bun and Node all expose the Node compatibility modules used here. They
// stay behind dynamic imports so browser/edge consumers that leave remux off do
// not load or execute any process/filesystem code.
export async function nodeRuntime(): Promise<Mp4RemuxRuntime> {
  const [{ spawn }, { mkdtemp, readFile, rm, writeFile }, { tmpdir }, { join }] = await Promise.all([
    import("node:child_process"),
    import("node:fs/promises"),
    import("node:os"),
    import("node:path"),
  ]);
  return {
    makeTempDir: (prefix) => mkdtemp(join(tmpdir(), prefix)),
    readFile: async (path) => new Uint8Array(await readFile(path)),
    removeDir: async (path) => {
      await rm(path, { force: true, recursive: true });
    },
    run: (command, args, signal) =>
      new Promise((resolve) => {
        if (signal?.aborted) {
          resolve({ stderr: "aborted", stdout: "", success: false });
          return;
        }
        const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
        const stdoutDecoder = new TextDecoder();
        const stderrDecoder = new TextDecoder();
        let stderr = "";
        let stdout = "";
        let settled = false;
        const finish = (result: CommandResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(result);
        };
        const killChild = (reason: string) => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
          finish({ stderr: stderr || reason, stdout, success: false });
        };
        const onAbort = () => killChild("aborted");
        const timer = setTimeout(() => killChild("process timed out"), DEFAULT_PROCESS_TIMEOUT_MS);
        signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout?.on("data", (chunk: Uint8Array) => {
          stdout += stdoutDecoder.decode(chunk, { stream: true });
        });
        child.stderr?.on("data", (chunk: Uint8Array) => {
          if (stderr.length < 4096) {
            stderr += stderrDecoder.decode(chunk, { stream: true }).slice(0, 4096 - stderr.length);
          }
        });
        child.once("error", (error) => finish({ stderr: error.message, stdout, success: false }));
        child.once("close", (code) => {
          stdout += stdoutDecoder.decode();
          if (stderr.length < 4096) {
            stderr += stderrDecoder.decode().slice(0, 4096 - stderr.length);
          }
          finish({ stderr, stdout, success: code === 0 });
        });
      }),
    writeFile: async (path, value) => {
      await writeFile(path, value);
    },
  };
}
