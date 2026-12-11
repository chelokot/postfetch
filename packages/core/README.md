# @postfetch/core

Zero-dependency typed core that turns Facebook, Instagram, LinkedIn, Pinterest, Reddit, SoundCloud, Spotify, Threads, TikTok, X and YouTube post URLs into media files. Part of [postfetch](https://github.com/chelokot/postfetch).

```ts
import { postfetch, download, downloadBlob, archive, toResponse, PostfetchError } from "@postfetch/core";

const result = await postfetch("https://vt.tiktok.com/ZSxpHvCUM/");
for (const item of result.items) {
  console.log(item.kind, item.mime, item.url);
}
```

`postfetch(url, options?)` detects the platform and resolves its media into a typed `PostfetchResult` (URLs plus the headers needed to fetch them). It performs no side effects beyond the lookup — `download`, `downloadBlob`, `archive` and `toResponse` materialize the result.

LinkedIn public posts also accept `lnkd.in` shortlinks, including `https://lnkd.in/p/…`.

Spotify track URLs are matched to YouTube by artist, title and duration, preferring
artist uploads and rejecting recognizable alternate versions unless requested.
Results have `platform: "spotify"`, Spotify metadata and
`metadata.extra.youtubeUrl` with the exact matched watch URL. Media items remain
YouTube videos and use the existing video + audio download path and HLS fallback.
`toResponse` also exposes the URL as `x-media-youtube-url`. Matching is heuristic;
no match throws a `404` `PostfetchError`. Spotify albums, playlists and shortlinks
are not supported.

`downloadBlob(itemOrUrl, options?)` materializes resolved media for clients that
need an uploadable `Blob`. Prefer `downloadBlob(item, { remux: true })` to
include separate audio, assemble HLS playlists and use the item's headers.
Passing only `item.url` fetches that URL alone and may omit separate audio;
for direct URLs, pass `{ headers: item.headers }` when needed. Set
`remux: true` to return `{ blob, thumbnail, width, height, duration }`: a
normalized MP4, upload thumbnail and calculated presentation metadata. Remuxing
defaults to off, uses `ffmpeg` and `ffprobe` from `PATH` unless their paths are
set, and throws if the complete result cannot be produced. The legacy
`(url, headers?, options?)` overload remains supported for non-remux downloads.

`buildAudioSliderVideo(items, { delay: 3000 })` returns an MP4 `Blob` from one or
more images/videos followed by exactly one audio item. `delay` sets the
milliseconds per visual, rounded up to 30 fps (minimum two frames). When there
are multiple visuals and the audio is longer than one full cycle, visuals loop
for enough whole cycles to cover the track. Slots include a right-to-left
transition lasting up to 300 ms or half the slot, including the wrap back to the
first visual between cycles. The last visual of the final cycle stays visible; a
single visual has no transition and stretches to cover longer audio. Videos loop
or trim to fit and their own audio is discarded; whenever the video is longer
than the audio (including partial final cycles), the trailing audio loops from
the start and trims to the end of the video.
The default 720×1280 canvas preserves
aspect ratio with black padding. `AudioSliderVideoOptions` supports `width` and
`height` (positive even integers), `fetch`, `ffmpegPath`, and `ffprobePath`. Requires
local FFprobe, FFmpeg with `libx264` and a runtime with filesystem/process access (Node, Bun,
Deno). Downloads retain item headers and assemble HLS; temporary files are
cleaned up on success and failure.

```ts
import { buildAudioSliderVideo } from "@postfetch/core";

const blob = await buildAudioSliderVideo(result.items, { delay: 3000 });
form.append("video", blob, "slideshow.mp4");
```

- `PostfetchOptions` — `{ fetch?: typeof fetch; preferredWidth?: number; tryMaxBytes?: number; languages?: string[]; comments?: number; clip?: { start: number; duration?: number } }`. `tryMaxBytes` is a soft byte cap. X probes every MP4 variant and selects the highest-quality complete result that fits, falling back to its smallest variants when none do. Other platforms return a smaller available rendition when possible and otherwise keep the normal result. `clip` is a YouTube time window in seconds: it is clamped to the video, renditions are sized by the window, and downloads fetch only the fragments covering it, with audio trimmed to the video's keyframe-aligned span. Inject `fetch` to unit-test resolvers offline.
- Every request rotates a consistent browser/app fingerprint, so a fixed user-agent never gets the whole fleet blocked.
- No runtime dependencies, no `yt-dlp`, no cookies. `ffmpeg` is only used when
  `downloadBlob(..., { remux: true })` or `buildAudioSliderVideo` is requested.

See the [root README](https://github.com/chelokot/postfetch#readme) for the full API table, supported inputs and the fingerprint design.

### X and Reddit comments

Pass `comments` to limit how many replies follow the linked post. X and Reddit
return replies from the longest available chain by the post's author, in order
from parent to child. If there is no author chain, the result contains direct
replies in the platform's ranking. Use `comments: k - 1` when `k` includes the
linked post.

### X text languages

Pass `postfetch(url, { languages: ["en", "ru"] })` to keep X posts written in
any allowed language. Other posts are translated to the first language in the
list, falling back to English and then the original if translation is unavailable.
The ordered list must be non-empty; omit it to keep original text. This applies
independently to quoted posts, parent posts and requested replies. Regional
variants match a base language (`en` allows `en-US`). Other platforms ignore it.

`metadata.extra.lang` remains the detected original language. Translated posts
also expose `metadata.extra.originalText` and `metadata.extra.translatedLang`.
Translations use FxTwitter's public translation API and do not alter video audio.
