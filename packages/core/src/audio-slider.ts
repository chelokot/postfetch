import { download, type DownloadOptions } from "./download";
import { PostfetchError, validClip, type MediaItem } from "./internal";
import { nodeRuntime } from "./mp4-remux";

/** Options for {@link buildAudioSliderVideo}. Requires a local FFmpeg binary. */
export type AudioSliderVideoOptions = DownloadOptions & {
  /** Time per visual item in milliseconds, including its outgoing transition. */
  delay: number;
  /** Output width in pixels; a positive even integer. Defaults to 720. */
  width?: number;
  /** Output height in pixels; a positive even integer. Defaults to 1280. */
  height?: number;
  /** FFmpeg command or executable path. Defaults to `ffmpeg` from PATH. */
  ffmpegPath?: string;
  /** FFprobe command or executable path used to measure audio. Defaults to `ffprobe`. */
  ffprobePath?: string;
};

const fps = 30;
const cycleRoundingEpsilon = 1e-4;

/**
 * Build an H.264/AAC MP4 Blob from one or more images/videos followed by exactly
 * one audio item. Downloads preserve each item's headers and assemble HLS.
 * Visuals retain their aspect ratio, padded with black to the output size.
 * Video clips play from the beginning, looping or trimming to fit; their own
 * audio is discarded. The final audio item's optional `clip` selects the attached
 * segment; otherwise the whole track plays.
 *
 * Each visual plays for `delay` ms (rounded up to 30 fps, minimum two frames).
 * When there are multiple visuals and the audio is longer than one full cycle,
 * the visuals loop for as many whole cycles as needed to cover the track, with
 * adjacent visuals (including the wrap from the last visual back to the first)
 * sliding right to left over the last 300 ms or half the slot, whichever is
 * shorter. The last visual of the final cycle stays on screen; a single visual
 * has no transition and stretches to cover the audio when the track is longer
 * than `delay`. Whenever the resulting video is longer than the audio (including
 * partial final cycles), the audio loops from the start and is trimmed to the
 * end of the video.
 *
 * Requires Node, Bun or Deno with filesystem/process access, FFprobe and FFmpeg
 * with libx264. Temporary files are removed on success and failure.
 *
 * @example
 * ```ts
 * const result = await postfetch(photoUrl);
 * const blob = await buildAudioSliderVideo(result.items, { delay: 3000 });
 * form.append("video", blob, "slideshow.mp4");
 * ```
 */
export async function buildAudioSliderVideo(
  items: readonly MediaItem[],
  options: AudioSliderVideoOptions,
): Promise<Blob> {
  if (
    !Array.isArray(items) || items.length < 2 || items.at(-1)?.kind !== "audio" ||
    Array.from(items.slice(0, -1)).some((item) => item?.kind !== "image" && item?.kind !== "video")
  ) {
    throw new PostfetchError(400, "Expected one or more image/video items followed by exactly one audio item");
  }
  if (!options || !Number.isFinite(options.delay) || options.delay <= 0) {
    throw new PostfetchError(400, "delay must be a positive finite number of milliseconds");
  }
  const clip = items.at(-1)?.clip;
  if (clip && !validClip(clip)) {
    throw new PostfetchError(400, "Audio clip must have a non-negative finite start and a positive finite duration");
  }
  const width = options.width ?? 720;
  const height = options.height ?? 1280;
  for (const [name, value] of [["width", width], ["height", height]] as const) {
    if (!Number.isSafeInteger(value) || value <= 0 || value % 2 !== 0) {
      throw new PostfetchError(400, `${name} must be a positive even integer`);
    }
  }
  const visuals = items.slice(0, -1);
  const slotFrames = Math.max(2, Math.ceil(options.delay * fps / 1000));
  if (!Number.isSafeInteger(slotFrames * visuals.length)) {
    throw new PostfetchError(400, "delay produces an unsupported video duration");
  }
  const ffmpegPath = options.ffmpegPath ?? "ffmpeg";
  const signal = options.signal;
  const io = await nodeRuntime();
  const directory = await io.makeTempDir("postfetch-slider-");
  try {
    // Numbered local paths keep remote filenames out of FFmpeg arguments.
    // Download every visual and the soundtrack concurrently.
    const paths = await Promise.all(
      items.map(async (item, index) => {
        const path = `${directory}/input-${index}`;
        const response = await download(item, options);
        await io.writeFile(path, new Uint8Array(await response.arrayBuffer()));
        return path;
      }),
    );
    if (clip) {
      const path = `${directory}/soundtrack.wav`;
      const trimmed = await io.run(
        ffmpegPath,
        [
          "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
          "-ss", String(clip.start), "-i", paths[visuals.length],
          ...(clip.duration === undefined ? [] : ["-t", String(clip.duration)]),
          "-map", "0:a:0", "-c:a", "pcm_s16le", path,
        ],
        signal,
      );
      if (!trimmed.success) {
        throw new PostfetchError(500, `Audio slider soundtrack trimming failed: ${trimmed.stderr}`);
      }
      paths[visuals.length] = path;
    }
    const probe = await io.run(
      options.ffprobePath ?? "ffprobe",
      [
        "-v", "error", "-select_streams", "a:0", "-show_entries",
        "stream=duration:format=duration", "-of", "json", paths[visuals.length],
      ],
      signal,
    );
    if (!probe.success) {
      throw new PostfetchError(500, `Audio slider duration probe failed: ${probe.stderr}`);
    }
    const audioDuration = readAudioDuration(probe.stdout);
    const singleVisual = visuals.length === 1;
    const cycleFrames = singleVisual
      ? Math.max(slotFrames, Math.ceil(audioDuration * fps))
      : slotFrames * visuals.length;
    const cycleSeconds = cycleFrames / fps;
    const cycles = singleVisual
      ? 1
      : Math.max(1, Math.ceil((audioDuration - cycleRoundingEpsilon) / cycleSeconds));
    const totalFrames = cycleFrames * cycles;
    if (!Number.isSafeInteger(totalFrames)) {
      throw new PostfetchError(500, "Audio slider duration is too large");
    }
    const slotSeconds = singleVisual ? cycleSeconds : slotFrames / fps;
    const transition = Math.min(0.3, slotSeconds / 2);
    const duration = totalFrames / fps;
    const loopAudio = audioDuration < duration - 1 / fps;
    const output = `${directory}/slideshow.mp4`;

    if (cycles === 1) {
      const args = buildVisualInputArgs(visuals, paths);
      if (loopAudio) {
        args.push("-stream_loop", "-1");
      }
      args.push("-i", paths[visuals.length]);
      const filters = buildCycleFilters(visuals, width, height, slotSeconds, transition, false);
      filters.push(`[${visuals.length}:a:0]asetpts=PTS-STARTPTS,apad,atrim=duration=${duration}[outa]`);
      args.push(
        "-filter_complex", filters.join(";"), "-map", "[outv]", "-map", "[outa]",
        "-t", String(duration), "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", output,
      );
      const result = await io.run(ffmpegPath, args, signal);
      if (!result.success) {
        throw new PostfetchError(500, `Audio slider video encoding failed: ${result.stderr}`);
      }
    } else {
      const loopCyclePath = `${directory}/loop.mp4`;
      const finalCyclePath = `${directory}/final.mp4`;
      const cycleSpecs = [[loopCyclePath, true], [finalCyclePath, false]] as const;
      const encodedResults = await Promise.all(
        cycleSpecs.map(([cyclePath, wrapToFirst]) => {
          const args = buildVisualInputArgs(visuals, paths);
          const filters = buildCycleFilters(visuals, width, height, slotSeconds, transition, wrapToFirst);
          args.push(
            "-filter_complex", filters.join(";"), "-map", "[outv]",
            "-frames:v", String(cycleFrames), "-an",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-bf", "0",
            "-g", String(cycleFrames), "-keyint_min", String(cycleFrames), "-sc_threshold", "0",
            "-video_track_timescale", "90000",
            cyclePath,
          );
          return io.run(ffmpegPath, args, signal);
        }),
      );
      const failed = encodedResults.find((entry) => !entry.success);
      if (failed) {
        throw new PostfetchError(500, `Audio slider video encoding failed: ${failed.stderr}`);
      }
      const concatListPath = `${directory}/concat.txt`;
      const concatEntries = [
        ...Array.from({ length: cycles - 1 }, () => "file 'loop.mp4'"),
        "file 'final.mp4'",
      ].join("\n");
      await io.writeFile(concatListPath, new TextEncoder().encode(`${concatEntries}\n`));
      const muxArgs = [
        "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "concat", "-safe", "0", "-i", concatListPath,
        ...(loopAudio ? ["-stream_loop", "-1"] : []),
        "-i", paths[visuals.length],
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "copy",
        "-af", `asetpts=PTS-STARTPTS,apad,atrim=duration=${duration}`,
        "-c:a", "aac", "-b:a", "192k",
        "-t", String(duration), "-movflags", "+faststart", output,
      ];
      const muxed = await io.run(ffmpegPath, muxArgs, signal);
      if (!muxed.success) {
        throw new PostfetchError(500, `Audio slider video encoding failed: ${muxed.stderr}`);
      }
    }

    const bytes = await io.readFile(output);
    if (bytes.length === 0) {
      throw new PostfetchError(500, "Audio slider video encoding produced an empty file");
    }
    const buffer = bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    return new Blob([buffer], { type: "video/mp4" });
  } finally {
    await io.removeDir(directory).catch(() => undefined);
  }
}

function buildVisualInputArgs(visuals: readonly MediaItem[], paths: readonly string[]): string[] {
  const args = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-filter_complex_threads", "1"];
  for (const [index, item] of visuals.entries()) {
    if (item.kind === "video") {
      args.push("-stream_loop", "-1");
    }
    args.push("-i", paths[index]);
  }
  return args;
}

function buildCycleFilters(
  visuals: readonly MediaItem[],
  width: number,
  height: number,
  slotSeconds: number,
  transition: number,
  wrapToFirst: boolean,
): string[] {
  const filters: string[] = [];
  for (let index = 0; index < visuals.length; index += 1) {
    const isImage = visuals[index].kind === "image";
    const scalePad =
      `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
    if (isImage) {
      // Scale and pad each still image once on its single decoded frame, then loop.
      const normalized = `[${index}:v:0]${scalePad},format=yuv420p`;
      if (index === 0 && wrapToFirst) {
        const mainLoop = Math.max(0, Math.ceil(slotSeconds * fps) + 1);
        const wrapLoop = Math.max(0, Math.ceil(transition * fps) + 1);
        filters.push(
          `${normalized},split=2[v0_a][v0_b]`,
          `[v0_a]loop=loop=${mainLoop}:size=1:start=0,setpts=N/(${fps}*TB),trim=duration=${slotSeconds},setpts=PTS-STARTPTS,fps=${fps},settb=AVTB[v0]`,
          `[v0_b]loop=loop=${wrapLoop}:size=1:start=0,setpts=N/(${fps}*TB),trim=duration=${transition},setpts=PTS-STARTPTS,fps=${fps},settb=AVTB[v0_wrap]`,
        );
      } else {
        const clipDuration = slotSeconds + (index > 0 ? transition : 0);
        const repeatCount = Math.max(0, Math.ceil(clipDuration * fps) + 1);
        filters.push(
          `${normalized},loop=loop=${repeatCount}:size=1:start=0,setpts=N/(${fps}*TB),trim=duration=${clipDuration},setpts=PTS-STARTPTS,fps=${fps},settb=AVTB[v${index}]`,
        );
      }
    } else {
      const normalized = `[${index}:v:0]setpts=PTS-STARTPTS,${scalePad},fps=${fps},format=yuv420p`;
      if (index === 0 && wrapToFirst) {
        filters.push(
          `${normalized},split=2[v0_a][v0_b]`,
          `[v0_a]trim=duration=${slotSeconds},setpts=PTS-STARTPTS,fps=${fps},settb=AVTB[v0]`,
          `[v0_b]trim=duration=${transition},setpts=PTS-STARTPTS,fps=${fps},settb=AVTB[v0_wrap]`,
        );
      } else {
        const clipDuration = slotSeconds + (index > 0 ? transition : 0);
        filters.push(`${normalized},trim=duration=${clipDuration},setpts=PTS-STARTPTS,fps=${fps},settb=AVTB[v${index}]`);
      }
    }
  }
  let current = "v0";
  for (let index = 1; index < visuals.length; index += 1) {
    const next = `slide${index}`;
    filters.push(`[${current}][v${index}]xfade=transition=slideleft:duration=${transition}:offset=${index * slotSeconds - transition},fps=${fps},settb=AVTB[${next}]`);
    current = next;
  }
  if (wrapToFirst) {
    filters.push(`[${current}][v0_wrap]xfade=transition=slideleft:duration=${transition}:offset=${visuals.length * slotSeconds - transition},fps=${fps},settb=AVTB[wrap]`);
    current = "wrap";
  }
  filters.push(`[${current}]format=yuv420p[outv]`);
  return filters;
}

function readAudioDuration(stdout: string): number {
  try {
    const parsed = JSON.parse(stdout) as { streams?: Array<{ duration?: string }>; format?: { duration?: string } };
    const stream = parsed.streams?.[0];
    const duration = [stream?.duration, parsed.format?.duration]
      .map(Number).find((value) => Number.isFinite(value) && value > 0);
    if (stream && duration !== undefined) return duration;
  } catch {
    // Missing, malformed or non-finite metadata cannot guarantee a complete track.
  }
  throw new PostfetchError(500, "Audio slider audio duration is unavailable");
}
