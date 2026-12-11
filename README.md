# postfetch

**Turn social post URLs into media files.** A zero-dependency typed core, a superminimal showcase Bun image, and deploy templates.

Send one URL, get back the media. Reels and videos come back as `video/mp4`, photos as `image/jpeg`, carousels and slideshows as a `zip`. No browser automation, no `yt-dlp`, no cookies — just the small Cobalt-style extraction paths needed for public posts, written by hand and fully typed. When a platform splits a video into separate DASH audio and video streams, they are remuxed into a single MP4 in-process. An optional `downloadBlob` mode can use a local `ffmpeg` binary to normalize arbitrary MP4 containers.

## What's in the box

| Artifact | Path | What it is |
| --- | --- | --- |
| `@postfetch/core` | [`packages/core`](packages/core) | The library. `postfetch(url)` → typed result. Zero runtime dependencies, injectable `fetch`, fully tested. |
| `@postfetch/server` | [`apps/server`](apps/server) | The showcase: a tiny Bun HTTP server, compiled to one UPX-packed binary in a `scratch` image (~27 MB). |
| `@postfetch/cli` | [`apps/cli`](apps/cli) | A ready-to-run command-line downloader: `postfetch <url> -o <dir>`. |
| templates | [`templates/`](templates) | Copy-and-go deploy starters: AWS Lambda, Bun/Node server, Cloudflare Worker, Azure Functions. |

## Use it as a library

```bash
bun add @postfetch/core         # or: npm i @postfetch/core
deno add jsr:@postfetch/core    # Deno / JSR
```

```ts
import { postfetch, download, downloadBlob, archive } from "@postfetch/core";

const result = await postfetch("https://www.instagram.com/reel/DZ0ixNxtvYq/");
// result.platform === "instagram"
// result.items === [{ kind: "video", mime: "video/mp4", filename, url, headers, ... }]

if (result.items.length === 1) {
  await Bun.write(result.items[0].filename, await download(result.items[0]));
} else {
  const { bytes, filename } = await archive(result);
  await Bun.write(filename, bytes);
}
```

`postfetch` only **resolves** the media (URLs + the headers needed to fetch them); you decide how to stream, store, or serve it. The `download`, `archive` and `toResponse` helpers cover the common cases.

### API

| Export | Signature | Notes |
| --- | --- | --- |
| `postfetch` | `(url, options?) => Promise<PostfetchResult>` | Detects the platform and resolves its media. |
| `detect` | `(url) => Platform` | `"facebook" \| "instagram" \| "linkedin" \| "pinterest" \| "reddit" \| "soundcloud" \| "spotify" \| "threads" \| "tiktok" \| "twitter" \| "youtube"`; throws on anything else. |
| `download` | `(item, options?) => Promise<Response>` | Fetches one item from its CDN with the right headers. |
| `downloadBlob` | `(itemOrUrl, options?) => Promise<Blob \| RemuxedVideo>` | Downloads a media item including separate audio, or a direct URL; `remux: true` also returns video upload metadata. |
| `buildAudioSliderVideo` | `(items, options) => Promise<Blob>` | Encodes images/videos followed by one audio item into an MP4 slideshow using local FFmpeg. |
| `archive` | `(result, options?) => Promise<{ bytes, filename, mime }>` | Zips every item (store mode, in-process). |
| `toResponse` | `(result, options?) => Promise<Response>` | One item → streamed file; many → zip. Used by the server and templates. |
| `PostfetchError` | `class { status, message }` | Carries an HTTP status for adapters to map. |

`PostfetchOptions` — `{ fetch?: typeof fetch; preferredWidth?: number; tryMaxBytes?: number; languages?: string[] }`. `tryMaxBytes` is a soft byte cap: postfetch probes the normally selected media with `HEAD` and, when it is too large, returns a smaller available rendition. For X videos, every MP4 variant is probed and the highest-quality combination whose complete result fits is selected; if none fit, the smallest variants are returned. Other platforms keep the normal result when its size or a smaller rendition cannot be discovered. `clip: { start, duration? }` downloads only that time window of a YouTube video: renditions are sized by the window and only the fragments covering it are fetched. Injecting `fetch` is what makes the resolvers unit-testable offline:

```ts
const result = await postfetch(url, { fetch: myStub });
```

Clients that must upload media themselves, such as Telegram rich-message
senders, can materialize protected CDN media without handling its request
body directly:

```ts
const [media] = (await postfetch(rawUrl)).items;
const video = await downloadBlob(media, {
  remux: true,
});
form.append("video", video.blob, media.filename);
form.append("thumbnail", video.thumbnail, "thumbnail.jpg");
```

Pass the full media item to include separate audio and assemble HLS playlists.
Passing only `media.url` downloads that URL alone, which may contain video without audio.

Buffered downloads (`downloadBlob`, archives, separate streams, and HLS) retry
interrupted response bodies up to three total attempts, with 500 ms and 1 s
backoff. Each retry restarts only the failed stream or segment and discards its
partial bytes. Plain `download` responses remain streamed to the caller.

`remux` defaults to `false`. When enabled, `downloadBlob` returns
`{ blob, thumbnail, width, height, duration }`: an FFmpeg stream-copy normalized
MP4 (fast-start, non-negative timestamps, no edit list), a JPEG thumbnail within
Telegram's 320x320/200 kB limits, and presentation metadata. It runs `ffmpeg`
and `ffprobe` from `PATH` by default (override with `ffmpegPath` and
`ffprobePath`) and throws if the complete result cannot be produced. The legacy
`(url, headers?, options?)` overload remains available for non-remux downloads.

Turn a photo carousel with a soundtrack into a video:

```ts
import { buildAudioSliderVideo, postfetch } from "@postfetch/core";

const result = await postfetch(photoUrl);
const blob = await buildAudioSliderVideo(result.items, { delay: 3000 });
form.append("video", blob, "slideshow.mp4");
```

`buildAudioSliderVideo` requires one or more `image`/`video` items followed by
exactly one `audio` item. `delay` sets the milliseconds per visual, rounded up
to 30 fps (minimum two frames). When there are multiple visuals and the audio is
longer than one full cycle, visuals loop for enough whole cycles to cover the
track. Each slot includes a right-to-left transition over the last 300 ms (or
half the slot, whichever is shorter), including the wrap back to the first
visual between cycles. The last visual of the final cycle stays on screen; a
single visual has no transition and stretches to cover the audio when the track
is longer than `delay`. Video clips loop or trim to fit; their original audio is
discarded. Whenever the video is longer than the audio (including partial final
cycles), the track loops from the start and is trimmed to the end of the video.

This path is platform-independent and also accepts one photo with a soundtrack.
An audio item's optional `clip: { start, duration? }` selects a segment in seconds
before duration calculation and looping; ordinary downloads retain the source
audio file. Instagram photo/carousel resolvers append licensed music or original
audio using this same contract, including the post's selected music segment.
When the public page omits music metadata, a best-effort mobile lookup supplements
it. Instagram may require login for that lookup; in that case the available
photos remain downloadable, without a fabricated soundtrack. Single video posts
retain the audio in their MP4 rather than replacing it with attributed music.

The returned `video/mp4` Blob contains H.264 video and AAC audio. Visuals fit
inside a 720×1280 canvas with black padding and preserved aspect ratio. Override
`width` and `height` with positive even integers. `AudioSliderVideoOptions` also
accepts `fetch`, `ffmpegPath`, and `ffprobePath`. Downloads preserve item headers and assemble
HLS/separate streams. This utility requires Node, Bun or Deno with filesystem
and process access, plus FFprobe and FFmpeg with the `libx264` encoder; it does not run in
browsers or edge workers. Temporary files are removed on success and failure.

## Run the server

```bash
bun install
bun start            # http://localhost:3040/?url=
curl -OJ 'http://localhost:3040/?url=https://vt.tiktok.com/ZSxpHvCUM/'

# Prefer the normal rendition, but try a smaller one when it exceeds 50 MB
curl -OJ 'http://localhost:3040/?tryMaxBytes=50000000&url=https%3A%2F%2Fwww.facebook.com%2Fshare%2Fr%2F19DLkVRYDA%2F'
```

Build the showcase image:

```bash
docker build -f apps/server/Dockerfile -t postfetch .
docker run --rm -p 3040:3040 postfetch
```

The response carries `x-media-platform`, `x-media-id`, `x-media-count` and (for single files) `x-media-kind`, plus a `content-disposition` filename.

## Use the CLI

```bash
bun install

# run it straight from the repo
bun apps/cli/src/index.ts https://www.instagram.com/reel/DZ0ixNxtvYq/ -o ~/Downloads

# or install the `postfetch` command and call it anywhere
cd apps/cli && bun link
postfetch https://vt.tiktok.com/ZSxpHvCUM/
```

A single post is written as one file, carousels and slideshows as a `.zip`; the written path is printed to stdout.

## Supported

| Platform | Input | Output |
| --- | --- | --- |
| TikTok | video URL or `vt.tiktok.com` shortlink | `video/mp4` |
| TikTok | image / slideshow post | `zip` of images (+ audio) |
| Instagram | reel, video, photo, or `/share/…` link | `video/mp4` or `image/jpeg` |
| Instagram | carousel | `zip` of images / videos |
| LinkedIn | public post with video, including `lnkd.in/p/…` shortlinks | highest-bitrate `video/mp4` |
| LinkedIn | public post with an image, including `lnkd.in` shortlinks | `image/jpeg` |
| YouTube | `watch`, `shorts`, `live`, `embed`, `youtu.be` | up to 1080p `video/mp4` (audio remuxed) |
| Facebook | reel, video, `/share/v/…`, `fb.watch` | `video/mp4` |
| Facebook | public text post | metadata (`items: []`) |
| X (Twitter) | tweet / status with video, gif, or photos (including an embedded quoted post) | `video/mp4`, `image/jpeg`, or `zip` |
| X (Twitter) | public text-only status | metadata (`items: []`) |
| Reddit | image or gallery post | `image/jpeg` or `zip` of images |
| Reddit | video post (audio remuxed in-process) | `video/mp4` |
| Reddit | text post | metadata (`items: []`) |
| Pinterest | image pin | `image/jpeg` |
| Pinterest | video pin (progressive rendition) | `video/mp4` |
| Pinterest | idea pin (HLS, video + audio merged) | `video/mp4` |
| SoundCloud | track (progressive or HLS) | `audio/mpeg` or `audio/mp4` |
| Spotify | public `open.spotify.com/track/…` link (also localized and embed links) | matching YouTube `video/mp4` (audio included) |
| Threads | public post, `/t/…`, or `/share/…` link (`threads.com`, `threads.net`) | `video/mp4`, image, `audio/mp4`, `zip`, or metadata (`items: []`) |

Spotify track links use public embed metadata to search YouTube by artist and
title. Matching checks title, primary artist and duration, rejects recognizable
covers, remixes and speed edits unless requested, and prefers artist uploads. It is a
heuristic: a missing match throws a `404` `PostfetchError` with reason `noMatch`,
which does not mean the Spotify track was removed. Matching allows one adjacent
letter swap in a long artist name on a Topic channel, and omitted soundtrack
context only when the remaining song/show title and all artist credits match.
If the first search or upload fails, it tries up to four query variants and
three original-recording uploads. As a last resort, it tries up to two matching
live performances. Joined title words and long vowel-free artist abbreviations
are recognized, such as `Moon Pills` / `Moonpills` and `Chkbns` / `Cheekbones`.
A live fallback sets `metadata.extra.youtubeLiveFallback` to `true`, while
`youtubeUrl` always identifies the selected upload.
Albums, playlists and Spotify shortlinks are not supported.

The matched video goes through the existing YouTube resolver and download path,
including separate audio and HLS fallback. The result has `platform: "spotify"`
and the Spotify track id and metadata; its media items retain their YouTube
platform, ids and filenames. The exact watch URL used is included in
`metadata.extra.youtubeUrl`:

```ts
const result = await postfetch("https://open.spotify.com/track/2qGURS7y8zM7STkxOLgnWO");
if (result.platform === "spotify") {
  console.log(result.metadata?.extra?.youtubeUrl); // https://www.youtube.com/watch?v=…
}
await Bun.write(result.items[0].filename, await download(result.items[0]));
```

For Spotify results, `toResponse` includes `x-media-youtube-url` alongside the
Spotify `x-media-platform` and `x-media-id`. The CLI prints `YouTube: <watch URL>`
to stderr after downloading, while stdout remains the written file path.

For an X quote post, `items` are ordered outer post first and quoted post second; each item's `id` identifies the status it came from. The quoted post's text and author are available at `metadata.extra.quotedTweet.metadata`. For replies, `metadata.extra.parentTweet` preserves the parent status id and normalized metadata when X includes it. Parent media is not added to `items`.

X website preview cards (`summary` and `summary_large_image`) contribute one image with `role: "linkPreview"`, using the original rendition when available or the largest supplied image otherwise. These images are downloadable through the same helpers as attachments. Previews follow attachment media, from the innermost quoted post back to the outer post, so each can be displayed below its post's content. Each preview retains its owning post's `id`; parent-post previews are excluded.

Reddit external-link posts also contribute one image with `role: "linkPreview"` from Reddit's `preview.images`, using a valid original source or the largest available resolution. Native photos, galleries, and videos take precedence, including crossposted attachments, so their preview images are not duplicated. Crossposts of external links inherit the parent's preview when needed. Self posts and posts without a valid preview remain metadata-only; thumbnail icons are not used as substitutes.

When both Reddit OAuth post lookups return 403, resolution falls back to the public page, Reddit's embedded gallery view, and then Reddit's Atom feed. Share-link responses are reused with the same client identity. The page fallback handles Reddit's fixed string-doubling form and its cookie-setting redirects without evaluating scripts. It reads the matching post's original photo, gallery originals, hosted video/GIF player, link preview, and body text; video manifests use the existing rendition selection and audio remuxer. The embedded view recovers complete galleries when the main page serves a CAPTCHA, retaining original image order and inline videos, including their separate audio when available. Incomplete galleries fail instead of returning only a cover or omitting a video. The Atom fallback matches the root post by ID and uses its original media link, never a comment image or gallery thumbnail. RSS rate-limit reset headers allow one bounded retry. Missing score, vote, and NSFW fields stay absent. Unsupported or incomplete media still fail when the fallbacks cannot supply the post. All requests use the caller's fetch implementation; no third-party resolver or implicit proxy bypass is added.

X's syndication endpoint can return only a preview of long posts. When a post or quote has a long-post marker or at least 270 characters of preview text, postfetch makes a best-effort request to the public [FxTwitter API](https://docs.fxembed.com/api/introduction/) for full text. Complete text already present in the X response needs no extra request. This adds an external service dependency for text expansion; if it fails or supplies no longer text, the original preview and media remain available. The length check is a heuristic, so some ordinary tweets also trigger a lookup, and unmarked shorter previews may remain truncated.

YouTube and Reddit hand out HD video and audio as separate streams; both are fetched and **remuxed into one MP4 in-process** at download time — recombining the fragments at the box level, no `ffmpeg` ([`remux.ts`](packages/core/src/remux.ts)). YouTube first tries the Android VR client for H.264 video close to the preferred width plus AAC audio. If that lookup fails or either stream rejects a download request, it retries with the visionOS client and selects a fragmented-MP4 HLS variant (VP9/AV1) with AAC-LC audio. Both paths prefer audio labeled as original over dubbed tracks, then use the default track when no original is identified. Direct audio bitrate is compared after track preference. MPEG-TS video variants are excluded. The packed AAC segments are packaged into MP4 while preserving their timestamps, then merged with the video. Pinterest idea pins and SoundCloud's HLS-only tracks also use **HLS playlists**, whose CMAF segments are assembled and merged in-process ([`hls.ts`](packages/core/src/hls.ts), [`packed-aac.ts`](packages/core/src/packed-aac.ts)). Pass the full media item to the download helpers so they include the audio and assemble HLS.

## Staying unblocked

Browser requests draw a **fresh, internally-consistent fingerprint** from a pool ([`fingerprint.ts`](packages/core/src/fingerprint.ts)): a Chrome UA carries a matching `sec-ch-ua` version and the right platform token, and the Instagram mobile path rotates real app UAs. YouTube uses matched Innertube client identities with an Android VR → visionOS fallback. Fingerprint consistency is unit-tested, and live tests exercise the platform requests.

This matters because, logged out, Instagram fingerprints the client: `api/v1/media/info` can return `403`, and the embed may carry only the cover image. The core reads inline page media first, but never accepts a cover as the result of an explicit reel URL; it continues through the current logged-out GraphQL query until it finds a real video.

## Layout

```
packages/core     @postfetch/core — the library
apps/server       @postfetch/server — showcase Bun image
apps/cli          @postfetch/cli — command-line downloader
templates/        aws-lambda · bun-server · cloudflare-worker · azure-functions
```

## Develop

```bash
bun install
bun run check                       # typecheck every workspace + unit tests
POSTFETCH_LIVE=1 bun test \
  packages/core/test/live.test.ts   # opt-in: hit the real platforms
```

CI runs the offline checks and the container build on every push, plus a non-gating live job (the reel-resolves-to-video regression and the fingerprint-rotation probe) on a schedule.

## Design

- TypeScript + Bun, zero runtime dependencies in the core.
- No browser automation, no `yt-dlp` / `youtubei.js` / Express / Axios / archive libraries.
- Fragmented-MP4 remuxing (DASH video+audio → one MP4) done by hand at the box level — no `ffmpeg`.
- Optional arbitrary-MP4 normalization uses a local `ffmpeg` binary only when `downloadBlob(..., { remux: true })` is requested.
- Optional slideshow encoding uses local FFmpeg when `buildAudioSliderVideo` is called.
- No env vars, no platform cookies.
- Hand-written Cobalt-style extraction for public posts; zips built in-process in store mode.

## License

MIT

### X and Reddit comments

Pass `comments: 5` to `postfetch(url, options)` to retrieve up to five replies after
the linked post. On X and Reddit, `result.comments` contains the longest available
chain of consecutive replies by the post's author, in parent-to-child order. The
limit applies after choosing the branch. If the post has no author chain, the
result contains direct replies ranked by FxTwitter or by Reddit's `top` sort.
Reddit also supports the mobile GraphQL fallback when OAuth comments are blocked.

Clients sending the first `k` messages including the linked post can pass
`comments: k - 1`. Every comment has its own `id`, `url`, `metadata` and downloadable
`items`. The main post still resolves when the comment lookup fails. Other
platforms return an empty `comments` array.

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
