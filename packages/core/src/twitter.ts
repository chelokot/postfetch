import {
  asUrl,
  bool,
  count,
  filename,
  isHttpUrl,
  isoFromDateString,
  number,
  object,
  selectSizedGroups,
  string,
  type PostMetadata,
  type TwitterCommunityNote,
  type TwitterExtra,
  type TwitterPoll,
  type TwitterPollChoice,
  type PostComment,
  type ResolveContext,
  type Json,
  type Net,
  type PostfetchResult,
  type MediaItem,
  type SizedCandidate,
} from "./internal";
import { browserUserAgent } from "./fingerprint";
import { ReplyTree } from "./reply-tree";

const MAX_CONVERSATION_PAGES = 20;
const CONVERSATION_SUBTREE_CONCURRENCY = 4;

export async function resolveTwitter(input: ResolveContext): Promise<PostfetchResult> {
  const id = tweetId(input.url);
  if (!id) {
    throw new Error("Tweet id not found");
  }
  let tweet: Json | null = null;
  let syndicationError: unknown;
  try {
    tweet = await syndication(input.net, id);
  } catch (error) {
    syndicationError = error;
  }
  if (!tweet || string(tweet.__typename) === "TweetTombstone") {
    const recovered = await twitterFallback(input.net, id);
    if (!recovered) {
      throw syndicationError ?? new Error("Tweet is unavailable or age-restricted");
    }
    tweet = recovered;
  }
  const posts = twitterTweets(tweet, id);
  const groups: SizedCandidate[][] = posts.flatMap(({ id: postId, tweet: post }) => {
    const media = Array.isArray(post.mediaDetails) ? post.mediaDetails.filter(object) : [];
    return media.flatMap((entry, index) => {
      const candidates = twitterCandidates(entry, postId, index + 1);
      return candidates.length > 0 ? [candidates] : [];
    });
  });
  // Quotes nest inside their containing post, so append each card as we unwind
  // the quote chain. Download order then matches the displayed post order.
  for (const { id: postId, tweet: post } of posts.toReversed()) {
    const card = twitterCardImage(post, postId);
    if (card) groups.push([{ quality: 0, item: card }]);
  }
  const [items, comments] = await Promise.all([
    input.tryMaxBytes === undefined
      ? Promise.resolve(groups.map((group) => group[0].item))
      : selectSizedGroups(input.net, groups, input.tryMaxBytes, { fallbackSmallestWhenOver: true }),
    twitterComments(input, id, tweet),
    enrichTwitterTexts(input, tweet, id),
  ]);
  // A text-only tweet is a valid result with metadata and no media. Syndication
  // has already failed or returned a tombstone when the tweet is unavailable,
  // so an empty item list here does not mean the lookup failed.
  return { archiveFilename: filename(`twitter_${id}.zip`), comments, id, items, metadata: twitterMetadata(tweet), platform: "twitter" };
}

function twitterVerified(user: Json): boolean | undefined {
  const legacy = bool(user.verified);
  const blue = bool(user.is_blue_verified);
  return legacy === true || blue === true ? true : (legacy ?? blue);
}

function twitterAvatar(value: unknown): string | undefined {
  const raw = string(value);
  if (!raw || !isHttpUrl(raw)) return undefined;
  return raw.replace(/_normal(\.[a-z0-9]+(?:\?.*)?)$/i, "_200x200$1");
}

export function twitterMetadata(tweet: Json): PostMetadata & { extra?: TwitterExtra } {
  const user = object(tweet.user) ? tweet.user : null;
  const avatar = user ? twitterAvatar(user.profile_image_url_https) : undefined;
  const extra: TwitterExtra = {};
  const lang = string(tweet.lang);
  if (lang) {
    extra.lang = lang;
  }
  const translated = string(tweet.translated_text);
  if (translated) {
    extra.originalText = cleanTwitterText(twitterText(tweet), tweet) ?? undefined;
    extra.translatedLang = string(tweet.translated_lang) ?? undefined;
  }
  const quotedTweet = object(tweet.quoted_tweet) ? tweet.quoted_tweet : null;
  const quotedId = quotedTweet ? string(quotedTweet.id_str) : null;
  if (quotedTweet && quotedId) {
    extra.quotedTweet = { id: quotedId, metadata: twitterMetadata(quotedTweet) };
  }
  const parent = object(tweet.parent) ? tweet.parent : null;
  const parentId = parent ? string(parent.id_str) : null;
  const replyToId = string(tweet.in_reply_to_status_id_str) ?? parentId;
  if (replyToId) extra.replyToId = replyToId;
  if (parent && parentId) {
    extra.parentTweet = { id: parentId, metadata: twitterMetadata(parent) };
  }
  const communityNote = parseCommunityNote(tweet);
  if (communityNote) extra.communityNote = communityNote;
  const poll = parsePoll(tweet);
  if (poll) extra.poll = poll;
  return {
    text: cleanTwitterText(translated ?? twitterText(tweet), tweet) ?? undefined,
    author: user
      ? {
          handle: string(user.screen_name) ?? undefined,
          name: string(user.name) ?? undefined,
          verified: twitterVerified(user),
          ...(avatar && { avatar }),
        }
      : undefined,
    createdAt: isoFromDateString(tweet.created_at),
    likeCount: count(tweet.favorite_count),
    commentCount: count(tweet.conversation_count),
    shareCount: count(tweet.retweet_count),
    viewCount: count(tweet.view_count),
    nsfw: bool(tweet.possibly_sensitive),
    extra,
  };
}

function noteText(tweet: Json): string | null {
  const note = object(tweet.note_tweet) ? tweet.note_tweet : null;
  const results = note && object(note.note_tweet_results) ? note.note_tweet_results : null;
  const result = results && object(results.result) ? results.result : null;
  return (result ? string(result.text) : null) ?? (note ? string(note.text) : null);
}

function twitterText(tweet: Json): string | null {
  return noteText(tweet) ?? string(tweet.full_text) ?? string(tweet.text);
}

// X serializes attachments as URLs in text. Only remove a trailing URL when
// the same post explicitly identifies it as media; ordinary links stay intact.
function cleanTwitterText(text: string | null, tweet: Json): string | null {
  if (text === null) return null;
  const entities = object(tweet.entities) ? tweet.entities : null;
  const media = [
    ...(entities && Array.isArray(entities.media) ? entities.media : []),
    ...(Array.isArray(tweet.mediaDetails) ? tweet.mediaDetails : []),
  ];
  const urls = new Set(media.filter(object).map((entry) => string(entry.url)).filter(Boolean));
  while (true) {
    const trailing: RegExpMatchArray | null = text.match(/(?:^|\s)(https?:\/\/\S+)\s*$/);
    if (!trailing || !urls.has(trailing[1])) break;
    text = text.slice(0, trailing.index).trimEnd();
  }
  return text.replace(/&(?:amp|gt|lt);/g, (entity) => entity === "&amp;" ? "&" : entity === "&gt;" ? ">" : "<");
}

function needsFullText(tweet: Json): boolean {
  if (noteText(tweet) || string(tweet.full_text)) {
    return false;
  }
  // Embedded quotes can omit note_tweet entirely. Near-limit text is only a
  // hint: ordinary long tweets may also incur a lookup, but are never shortened.
  return object(tweet.note_tweet) || bool(tweet.truncated) === true || (string(tweet.text)?.length ?? 0) >= 270;
}

async function enrichTwitterTexts(input: ResolveContext, tweet: Json, rootId: string): Promise<void> {
  const allPosts = twitterTweets(tweet, rootId, true);
  const postMap = new Map(allPosts.map(({ id, tweet: post }) => [id, post]));
  const languages = input.languages;

  const isAllowedLang = (lang: string): boolean =>
    Boolean(languages?.some((language) => lang === language || lang.startsWith(`${language}-`)));

  const needsTranslate = (post: Json): boolean => {
    if (!languages?.length || !twitterText(post)) return false;
    const lang = string(post.lang)?.toLowerCase();
    return !(lang && isAllowedLang(lang));
  };

  // When a tweet needs both full-text expansion AND translation, a single
  // FxTwitter `/status/:id/:target` call supplies both full raw_text and
  // translation in one round-trip.
  const applyFullText = (fxTweet: Json) => {
    let current: Json | null = fxTweet;
    const seen = new Set<string>();
    while (current) {
      const currentId = string(current.id);
      if (!currentId || seen.has(currentId)) break;
      seen.add(currentId);
      const target = postMap.get(currentId);
      const raw = object(current.raw_text) ? string(current.raw_text.text) : null;
      const text = raw ?? string(current.text);
      if (target && needsFullText(target) && text && text.length > (twitterText(target)?.length ?? 0)) {
        target.full_text = text;
      }
      if (target && object(current.community_note) && !object(target.community_note)) {
        target.community_note = current.community_note;
      }
      if (target && object(current.poll) && !object(target.poll)) {
        target.poll = current.poll;
      }
      current = object(current.quote) ? current.quote : null;
    }
  };

  // Run expansion first on posts that don't need translation (so quotes embedded
  // in an outer FxTwitter payload don't trigger redundant lookups), while posts
  // needing translation expand & translate in a single pass.
  for (const { id, tweet: post } of allPosts) {
    if (!needsFullText(post) || needsTranslate(post)) continue;
    try {
      const response = await input.net(`https://api.fxtwitter.com/status/${id}`, {
        headers: { accept: "application/json", "user-agent": browserUserAgent() },
      }, 1);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      const payload: unknown = await response.json();
      if (!object(payload) || payload.code !== 200 || !object(payload.tweet) || string(payload.tweet.id) !== id) {
        continue;
      }
      applyFullText(payload.tweet);
    } catch {
      // A text enrichment outage must not discard a valid syndication result.
    }
  }

  await Promise.all(allPosts.map(({ id, tweet: post }) => translateTwitterText(input, post, id, applyFullText)));
}

async function translateTwitterText(
  input: ResolveContext,
  tweet: Json,
  id: string,
  onFxTweet?: (fxTweet: Json) => void,
): Promise<void> {
  const languages = input.languages;
  if (!languages?.length || !twitterText(tweet)) return;
  const lang = string(tweet.lang)?.toLowerCase();
  const allowed = (source: string) => languages.some((language) => source === language || source.startsWith(`${language}-`));
  if (lang && allowed(lang)) return;
  for (const target of new Set([languages[0], "en"])) {
    try {
      const response = await input.net(`https://api.fxtwitter.com/status/${id}/${target}`, {
        headers: { accept: "application/json", "user-agent": browserUserAgent() },
      }, 1);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      const payload: unknown = await response.json();
      if (!object(payload) || payload.code !== 200 || !object(payload.tweet) || string(payload.tweet.id) !== id) continue;
      const post = payload.tweet;
      onFxTweet?.(post);
      const translation = object(post.translation) ? post.translation : null;
      const source = (string(post.lang) ?? string(translation?.source_lang))?.toLowerCase();
      // The richer lookup may identify a language omitted by syndication.
      if (source && source !== "und") {
        tweet.lang = source;
        if (allowed(source)) return;
      }
      const text = translation ? string(translation.text) : null;
      if (!text?.trim() || string(translation?.target_lang)?.toLowerCase() !== target) continue;
      // FxTwitter can return DeepL's client-upgrade error as a successful
      // translation. It is an upstream failure, not the author's post text.
      if (text.includes("You're using an older version of DeepL.")) continue;
      tweet.translated_text = text;
      tweet.translated_lang = target;
      return;
    } catch {
      // Translation is optional; a failed lookup must not lose the post.
    }
  }
}

function twitterTweets(tweet: Json, rootId: string, includeParents = false): Array<{ id: string; tweet: Json }> {
  const tweets: Array<{ id: string; tweet: Json }> = [];
  const seen = new Set<string>();
  const visit = (current: Json, fallbackId?: string): void => {
    const id = string(current.id_str) ?? fallbackId;
    if (!id || seen.has(id)) return;
    seen.add(id);
    tweets.push({ id, tweet: current });
    if (object(current.quoted_tweet)) visit(current.quoted_tweet);
    if (includeParents && object(current.parent)) visit(current.parent);
  };
  visit(tweet, rootId);
  return tweets;
}

const SYNDICATION_ORIGIN = "https://platform.twitter.com";

// The public syndication endpoint returns tweet media (video variants + photos)
// without a guest token or bearer. X validates the embed Origin header along
// with deterministic query parameters computed from the tweet id.
async function syndication(net: Net, id: string): Promise<Json> {
  const response = await net(syndicationUrl(id), {
    headers: {
      accept: "application/json",
      origin: SYNDICATION_ORIGIN,
      referer: `${SYNDICATION_ORIGIN}/`,
      "user-agent": browserUserAgent(),
    },
  });
  if (!response.ok) {
    throw new Error(`Twitter syndication failed: ${response.status}`);
  }
  const payload: unknown = await response.json();
  if (!object(payload)) {
    throw new Error("Twitter response invalid");
  }
  return payload;
}

export function syndicationUrl(id: string): string {
  const rand = mulberry32(syndicationSeed(id));
  const nextByte = () => Math.floor(rand() * 256);
  const params = new URLSearchParams({ id, lang: "en", token: syndicationToken(id) });
  for (let i = 0; i < scaleByte(nextByte(), 4, 10); i += 1) {
    const key = rand().toString(36).slice(2, 8);
    const tail = String(Number(id) * nextByte()).slice(-scaleByte(nextByte(), 7, 15)).split("e")[0] || "-1";
    const digits = tail.split("").reverse().join("").replace(/0/g, "");
    params.set(key, (Number(digits) * Math.PI).toString(36).replace(".", "8"));
  }
  return `https://cdn.syndication.twimg.com/tweet-result?${params.toString()}`;
}

function syndicationSeed(id: string): number {
  let hash = 9;
  for (let i = 0; i < id.length; i += 1) {
    hash = Math.imul(hash ^ id.charCodeAt(i), 387420489);
  }
  return hash ^ (hash >>> 9);
}

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    const t0 = (state += 1831565813);
    let t = Math.imul(t0 ^ (t0 >>> 15), t0 | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function scaleByte(byte: number, min: number, max: number): number {
  return Number(((byte * (max - min)) / 255 + min).toFixed(2));
}

function syndicationToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

function normalizeFxMedia(tweet: Json): Json[] {
  const media = object(tweet.media) ? tweet.media : null;
  if (!media) return [];
  const all = Array.isArray(media.all)
    ? media.all
    : [...(Array.isArray(media.videos) ? media.videos : []), ...(Array.isArray(media.photos) ? media.photos : [])];
  const details: Json[] = [];
  for (const entry of all.filter(object)) {
    const type = string(entry.type);
    if (type === "video" || type === "gif") {
      const rawVariants = Array.isArray(entry.variants) ? entry.variants.filter(object) : [];
      const variants = rawVariants
        .map((variant) => {
          const url = string(variant.url);
          if (!url || !isHttpUrl(url)) return null;
          return {
            bitrate: count(variant.bitrate) ?? 0,
            content_type: string(variant.content_type) ?? "video/mp4",
            url,
          };
        })
        .filter((variant): variant is NonNullable<typeof variant> => variant !== null);
      const fallbackUrl = string(entry.url);
      if (variants.length === 0 && fallbackUrl && isHttpUrl(fallbackUrl)) {
        variants.push({ bitrate: 0, content_type: "video/mp4", url: fallbackUrl });
      }
      if (variants.length > 0) {
        details.push({ type: type === "gif" ? "animated_gif" : "video", video_info: { variants } });
      }
    } else if (type === "photo") {
      const url = string(entry.url);
      if (url && isHttpUrl(url)) {
        details.push({ type: "photo", media_url_https: url });
      }
    }
  }
  return details;
}

function normalizeFxTweet(tweet: Json): Json {
  const authorObj = object(tweet.author) ? tweet.author : null;
  const verification = authorObj && object(authorObj.verification) ? authorObj.verification : null;
  const quote = object(tweet.quote) ? tweet.quote : null;
  const rawText = object(tweet.raw_text) ? string(tweet.raw_text.text) : null;
  const text = rawText ?? string(tweet.text);
  const createdEpoch = count(tweet.created_timestamp);
  return {
    id_str: string(tweet.id),
    full_text: text,
    lang: string(tweet.lang),
    created_at: createdEpoch !== undefined ? new Date(createdEpoch * 1000).toISOString() : string(tweet.created_at),
    favorite_count: count(tweet.likes),
    conversation_count: count(tweet.replies),
    retweet_count: count(tweet.retweets),
    view_count: count(tweet.views),
    possibly_sensitive: bool(tweet.possibly_sensitive),
    in_reply_to_status_id_str: string(tweet.replying_to_status),
    user: authorObj
      ? {
          screen_name: string(authorObj.screen_name),
          name: string(authorObj.name),
          verified: verification ? bool(verification.verified) : undefined,
          profile_image_url_https: string(authorObj.avatar_url),
        }
      : undefined,
    mediaDetails: normalizeFxMedia(tweet),
    ...(object(tweet.community_note) ? { community_note: tweet.community_note } : {}),
    ...(object(tweet.poll) ? { poll: tweet.poll } : {}),
    ...(quote && string(quote.id) ? { quoted_tweet: normalizeFxTweet(quote) } : {}),
  };
}

function parseCommunityNote(tweet: Json): TwitterCommunityNote | undefined {
  // FxTwitter shape: { text, entities }
  const fxNote = object(tweet.community_note) ? tweet.community_note : null;
  if (fxNote) {
    const text = string(fxNote.text);
    if (text) {
      const urls = extractNoteUrls(fxNote.entities);
      return { text, ...(urls.length > 0 ? { urls } : {}) };
    }
  }
  // X syndication shape: birdwatch_pivot.subtitle.text
  const pivot = object(tweet.birdwatch_pivot) ? tweet.birdwatch_pivot : null;
  const subtitle = pivot && object(pivot.subtitle) ? pivot.subtitle : null;
  const text = subtitle ? string(subtitle.text) : pivot ? string(pivot.shorttitle) : null;
  if (!text) return undefined;
  const urls = extractNoteUrls(subtitle?.entities);
  return { text, ...(urls.length > 0 ? { urls } : {}) };
}

function extractNoteUrls(value: unknown): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!object(node)) return;
    for (const candidate of [node.url, node.expanded_url]) {
      const raw = string(candidate);
      if (raw && isHttpUrl(raw) && !seen.has(raw)) {
        seen.add(raw);
        urls.push(raw);
      }
    }
    for (const key in node) {
      if (key !== "url" && key !== "expanded_url") visit(node[key]);
    }
  };
  visit(value);
  return urls;
}

function parsePoll(tweet: Json): TwitterPoll | undefined {
  // FxTwitter shape: { choices: [{ label, count, percentage }], total_votes, ended, ends_at }
  const fxPoll = object(tweet.poll) ? tweet.poll : null;
  if (fxPoll && Array.isArray(fxPoll.choices)) {
    const choices: TwitterPollChoice[] = [];
    for (const entry of fxPoll.choices.filter(object)) {
      const label = string(entry.label);
      const votes = count(entry.count);
      const pct = number(entry.percentage);
      if (!label || votes === undefined) continue;
      choices.push({ label, count: votes, percentage: pct ?? 0 });
    }
    if (choices.length > 0) {
      const totalVotes = count(fxPoll.total_votes) ?? choices.reduce((sum, choice) => sum + choice.count, 0);
      const normalized = choices.map((choice) => ({
        ...choice,
        percentage: choice.percentage > 0 || totalVotes === 0
          ? Math.round(choice.percentage * 10) / 10
          : Math.round((choice.count / totalVotes) * 1000) / 10,
      }));
      const endsAt = isoFromDateString(fxPoll.ends_at ?? fxPoll.end_datetime);
      return {
        choices: normalized,
        totalVotes,
        ended: bool(fxPoll.ended) ?? (fxPoll.voting_status === "closed"),
        ...(endsAt ? { endsAt } : {}),
      };
    }
  }
  // X syndication poll card shape: card.name starts with "poll"
  const card = object(tweet.card) ? tweet.card : null;
  const cardName = card ? string(card.name) : null;
  if (!card || !cardName || !/^poll\d+choice/i.test(cardName)) return undefined;
  const bindings = object(card.binding_values) ? card.binding_values : null;
  if (!bindings) return undefined;
  const rawChoices: Array<{ count: number; label: string }> = [];
  for (let i = 1; i <= 4; i += 1) {
    const labelObj = object(bindings[`choice${i}_label`]) ? bindings[`choice${i}_label`] : null;
    const countObj = object(bindings[`choice${i}_count`]) ? bindings[`choice${i}_count`] : null;
    const label = labelObj ? string((labelObj as Json).string_value) : null;
    const votes = countObj ? count((countObj as Json).string_value) : undefined;
    if (label) rawChoices.push({ label, count: votes ?? 0 });
  }
  if (rawChoices.length === 0) return undefined;
  const totalVotes = rawChoices.reduce((sum, choice) => sum + choice.count, 0);
  const finalObj = object(bindings.counts_are_final) ? bindings.counts_are_final : null;
  const endsObj = object(bindings.end_datetime_utc) ? bindings.end_datetime_utc : null;
  const endsAt = endsObj ? isoFromDateString((endsObj as Json).string_value) : undefined;
  return {
    choices: rawChoices.map((choice) => ({
      label: choice.label,
      count: choice.count,
      percentage: totalVotes > 0 ? Math.round((choice.count / totalVotes) * 1000) / 10 : 0,
    })),
    totalVotes,
    ended: finalObj ? bool((finalObj as Json).boolean_value) ?? false : false,
    ...(endsAt ? { endsAt } : {}),
  };
}

function normalizeVxTweet(tweet: Json): Json {
  const mediaList = Array.isArray(tweet.media_extended) ? tweet.media_extended.filter(object) : [];
  const mediaDetails: Json[] = [];
  for (const entry of mediaList) {
    const url = string(entry.url);
    if (!url || !isHttpUrl(url)) continue;
    const type = string(entry.type);
    if (type === "video" || type === "gif") {
      mediaDetails.push({
        type: type === "gif" ? "animated_gif" : "video",
        video_info: { variants: [{ bitrate: 0, content_type: "video/mp4", url }] },
      });
    } else {
      mediaDetails.push({ type: "photo", media_url_https: url });
    }
  }
  const qrt = object(tweet.qrt) ? tweet.qrt : null;
  const createdEpoch = count(tweet.date_epoch);
  return {
    id_str: string(tweet.tweetID),
    full_text: string(tweet.text),
    lang: string(tweet.lang),
    created_at: createdEpoch !== undefined ? new Date(createdEpoch * 1000).toISOString() : string(tweet.date),
    favorite_count: count(tweet.likes),
    conversation_count: count(tweet.replies),
    retweet_count: count(tweet.retweets),
    possibly_sensitive: bool(tweet.possibly_sensitive),
    in_reply_to_status_id_str: string(tweet.replyingToID),
    user: string(tweet.user_screen_name) || string(tweet.user_name)
      ? {
          screen_name: string(tweet.user_screen_name),
          name: string(tweet.user_name),
          profile_image_url_https: string(tweet.user_profile_image_url),
        }
      : undefined,
    mediaDetails,
    ...(qrt && string(qrt.tweetID) ? { quoted_tweet: normalizeVxTweet(qrt) } : {}),
  };
}

async function twitterFallback(net: Net, id: string): Promise<Json | null> {
  const headers = { accept: "application/json", "user-agent": browserUserAgent() };
  const fx = await net(`https://api.fxtwitter.com/status/${encodeURIComponent(id)}`, { headers }, 1).catch(() => null);
  if (fx?.ok) {
    const payload: unknown = await fx.json().catch(() => null);
    if (object(payload) && payload.code === 200 && object(payload.tweet)) {
      const normalized = normalizeFxTweet(payload.tweet);
      if ((Array.isArray(normalized.mediaDetails) && normalized.mediaDetails.length > 0) || string(normalized.full_text)) {
        return normalized;
      }
    }
  }
  const vx = await net(`https://api.vxtwitter.com/Twitter/status/${encodeURIComponent(id)}`, { headers }, 1).catch(() => null);
  if (vx?.ok) {
    const payload: unknown = await vx.json().catch(() => null);
    if (object(payload) && string(payload.tweetID)) {
      const normalized = normalizeVxTweet(payload);
      if ((Array.isArray(normalized.mediaDetails) && normalized.mediaDetails.length > 0) || string(normalized.full_text)) {
        return normalized;
      }
    }
  }
  return null;
}

function twitterCandidates(entry: Json, id: string, index: number): SizedCandidate[] {
  const headers = { "user-agent": browserUserAgent() };
  const type = string(entry.type);
  if (type === "video" || type === "animated_gif") {
    return videoVariants(entry).map(({ bitrate, url }) => ({
      quality: bitrate,
      item: { filename: filename(`twitter_${id}_${index}.mp4`), headers, id, kind: "video", mime: "video/mp4", platform: "twitter", url },
    }));
  }
  const photo = string(entry.media_url_https);
  return photo
    ? [{ quality: 0, item: { filename: filename(`twitter_${id}_${index}.jpg`), headers, id, kind: "image", mime: "image/jpeg", platform: "twitter", url: photo.includes("?") ? photo : `${photo}?name=orig` } }]
    : [];
}

function twitterCardImage(tweet: Json, id: string): MediaItem | null {
  const card = object(tweet.card) ? tweet.card : null;
  if (!card || (card.name !== "summary" && card.name !== "summary_large_image")) return null;
  const bindings = object(card.binding_values) ? card.binding_values : {};
  const images = Object.entries(bindings).flatMap(([key, value]) => {
    // Select a single preview, excluding site icons and unrelated card assets.
    if (!/^(photo_image_full_size|summary_photo_image|thumbnail_image)(_(original|x_large|large|small))?$/.test(key)
      || !object(value) || !object(value.image_value)) return [];
    const image = value.image_value;
    const rawUrl = string(image.url);
    if (!rawUrl) return [];
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") return [];
      const format = (url.searchParams.get("format") ?? url.pathname.match(/\.(jpe?g|png|webp|gif)$/i)?.[1] ?? "jpg").toLowerCase();
      const extension = format === "jpeg" ? "jpg" : format;
      if (!["jpg", "png", "webp", "gif"].includes(extension)) return [];
      return [{
        url: url.href, extension,
        original: key.endsWith("_original") ? 1 : 0,
        area: Math.max(0, number(image.width) ?? 0) * Math.max(0, number(image.height) ?? 0),
      }];
    } catch {
      return [];
    }
  }).sort((a, b) => b.original - a.original || b.area - a.area);
  const image = images[0];
  return image ? {
    filename: filename(`twitter_${id}_preview.${image.extension}`),
    headers: { "user-agent": browserUserAgent() },
    id, kind: "image", mime: `image/${image.extension === "jpg" ? "jpeg" : image.extension}`,
    platform: "twitter", role: "linkPreview", url: image.url,
  } : null;
}

function videoVariants(entry: Json): Array<{ bitrate: number; url: string }> {
  const info = object(entry.video_info) ? entry.video_info : null;
  const variants = info && Array.isArray(info.variants) ? info.variants.filter(object) : [];
  const seen = new Set<string>();
  return variants
    .flatMap((variant) => {
      const url = string(variant.url);
      if (string(variant.content_type) !== "video/mp4" || !url || seen.has(url)) {
        return [];
      }
      seen.add(url);
      return [{ bitrate: number(variant.bitrate) ?? 0, url }];
    })
    .sort((left, right) => right.bitrate - left.bitrate);
}

export function tweetId(input: string): string | null {
  return asUrl(input).pathname.match(/\/status(?:es)?\/(\d+)/)?.[1] ?? null;
}

async function twitterComments(input: ResolveContext, id: string, tweet: Json): Promise<PostComment[]> {
  const limit = input.comments ?? 0;
  if (!Number.isSafeInteger(limit) || limit <= 0) return [];
  const tree = new ReplyTree<Json>(id);
  const user = object(tweet.user) ? tweet.user : {};
  let authorId = string(user.id_str);
  let authorHandle = string(user.screen_name)?.toLowerCase();

  async function collectConversation(parentId: string) {
    const cursors = new Set<string>();
    let cursor: string | null = null;
    const root = parentId === id;
    for (let page = 0; page < MAX_CONVERSATION_PAGES; page += 1) {
      const url = new URL(`https://api.fxtwitter.com/2/conversation/${encodeURIComponent(parentId)}`);
      if (cursor) url.searchParams.set("cursor", cursor);
      const response = await input.net(url.href, { headers: { accept: "application/json", "user-agent": browserUserAgent() } }, 1);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error("Comment lookup failed");
      }
      const payload: unknown = await response.json();
      if (!object(payload) || payload.code !== 200 || (!Array.isArray(payload.replies) && !Array.isArray(payload.thread))) {
        throw new Error("Invalid comments");
      }
      if (root && !cursor) {
        const status = object(payload.status) ? payload.status : {};
        const author = object(status.author) ? status.author : object(payload.author) ? payload.author : {};
        authorId ??= string(author.id);
        authorHandle ??= string(author.screen_name)?.toLowerCase();
      }
      const replies = Array.isArray(payload.replies) ? payload.replies : [];
      const thread = Array.isArray(payload.thread) ? payload.thread : [];
      let foundReply = false;
      for (const reply of [...replies, ...thread]) {
        if (!object(reply)) continue;
        const replyId = string(reply.id);
        const parent = object(reply.replying_to) ? string(reply.replying_to.status) : null;
        if (!replyId || !parent) continue;
        const author = object(reply.author) ? reply.author : {};
        const replyAuthorId = string(author.id);
        const byAuthor = authorId && replyAuthorId
          ? replyAuthorId === authorId
          : !!authorHandle && string(author.screen_name)?.toLowerCase() === authorHandle;
        if (tree.add({ id: replyId, parentId: parent, byAuthor, value: reply })) foundReply = true;
      }
      // FxTwitter can keep issuing cursors even after a conversation is exhausted.
      if (!foundReply) break;
      if (!authorId && !authorHandle && tree.children().length >= limit) break;
      cursor = object(payload.cursor) ? string(payload.cursor.bottom) : null;
      if (!cursor || cursors.has(cursor)) break;
      cursors.add(cursor);
    }
  }

  try {
    await collectConversation(id);
  } catch {
    if (tree.children().length < limit && !tree.children().some((reply) => reply.byAuthor)) return [];
  }

  // FxTwitter may return only a preview of a reply's subtree in the root conversation.
  const expanded = new Set<string>();
  while (true) {
    const batch: string[] = [];
    for (const reply of tree.authorReplies()) {
      if (expanded.has(reply.id)) continue;
      const replyCount = count(reply.value.replies);
      if (replyCount !== undefined && replyCount <= tree.children(reply.id).length) {
        expanded.add(reply.id);
        continue;
      }
      expanded.add(reply.id);
      batch.push(reply.id);
      if (batch.length >= CONVERSATION_SUBTREE_CONCURRENCY) break;
    }
    if (batch.length === 0) break;
    await Promise.all(batch.map((replyId) => collectConversation(replyId).catch(() => {})));
  }
  return Promise.all(tree.select(limit).map(async ({ id, value }) => {
    await translateTwitterText(input, value, id);
    return twitterComment(value, id);
  }));
}

function twitterComment(reply: Json, id: string): PostComment {
  const author = object(reply.author) ? reply.author : {};
  const verification = object(author.verification) ? author.verification : {};
  const avatar = twitterAvatar(author.avatar_url);
  const media = object(reply.media) && Array.isArray(reply.media.all) ? reply.media.all.filter(object) : [];
  const items: MediaItem[] = media.flatMap((entry, index) => {
    const url = string(entry.url);
    const photo = entry.type === "photo";
    if (!url || (!photo && entry.type !== "video" && entry.type !== "gif" && entry.type !== "animated_gif")) return [];
    return [{
      id,
      platform: "twitter",
      filename: filename(`twitter_${id}_${index + 1}.${photo ? "jpg" : "mp4"}`),
      kind: photo ? "image" : "video",
      mime: photo ? "image/jpeg" : "video/mp4",
      url,
      headers: { "user-agent": browserUserAgent() },
    }];
  });
  return {
    id,
    url: `https://x.com/i/status/${id}`,
    items,
    metadata: {
      text: cleanTwitterText(string(reply.translated_text) ?? string(reply.text), reply) ?? undefined,
      author: {
        handle: string(author.screen_name) ?? undefined,
        name: string(author.name) ?? undefined,
        verified: bool(verification.verified),
        ...(avatar && { avatar }),
      },
      createdAt: isoFromDateString(reply.created_at),
      likeCount: count(reply.likes),
      commentCount: count(reply.replies),
      shareCount: count(reply.reposts),
      viewCount: count(reply.views),
      nsfw: bool(reply.possibly_sensitive),
    },
  };
}
