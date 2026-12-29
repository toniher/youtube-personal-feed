import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { youtube, type youtube_v3 } from "@googleapis/youtube";
import { OAuth2Client } from "google-auth-library";
import { loadEnv, tokenFilePath } from "./config.js";
import type { FeedVideo, SubscriptionItem, VideoDetail } from "./types.js";

const SUBSCRIPTIONS_TTL_MS = 30 * 60 * 1000;
const UPLOADS_TTL_MS = 10 * 60 * 1000;
export const MAX_CACHE_ENTRIES = 500;
export const MAX_SUBSCRIPTION_PAGES = 50;
export const FEED_CONCURRENCY = 10;
const MAX_ERROR_MESSAGE_LENGTH = 300;

export const SUBSCRIPTIONS_FIELDS =
  "items(snippet(title,description,publishedAt,resourceId/channelId,thumbnails/default/url)),nextPageToken";
export const PLAYLIST_ITEMS_FIELDS =
  "items(contentDetails/videoId,snippet(title,description,publishedAt,channelId,channelTitle,videoOwnerChannelId,videoOwnerChannelTitle)),nextPageToken";
export const VIDEO_DETAIL_FIELDS =
  "items(snippet(title,description,publishedAt,channelId,channelTitle,liveBroadcastContent),contentDetails/duration,statistics(viewCount,likeCount,commentCount))";

const AUTH_ERROR_REASONS = new Set(["authError", "required"]);

const QUOTA_ERROR_REASONS = new Set([
  "quotaExceeded",
  "dailyLimitExceeded",
  "rateLimitExceeded",
  "userRateLimitExceeded",
]);

const ACCESS_DENIED_REASONS = new Set([
  "accessNotConfigured",
  "playlistItemsNotAccessible",
  "subscriptionForbidden",
  "insufficientPermissions",
  "forbidden",
  "channelClosed",
  "channelSuspended",
]);

export function uploadsPlaylistId(channelId: string): string {
  return channelId.startsWith("UC") ? `UU${channelId.slice(2)}` : channelId;
}

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

interface PlaylistCacheValue {
  items: FeedVideo[];
  fetchedMax: number;
  exhausted: boolean;
}

interface SubscriptionsCacheState {
  expiresAt: number;
  items: SubscriptionItem[];
  seenChannelIds: Set<string>;
  nextPageToken?: string;
  seenPageTokens: Set<string>;
  pagesFetched: number;
  complete: boolean;
}

function getFreshCache<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
): T | undefined {
  const cached = cache.get(key);
  if (!cached) return undefined;
  if (cached.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  // Refresh Map insertion order for LRU eviction.
  cache.delete(key);
  cache.set(key, cached);
  return cached.value;
}

function setBoundedCache<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string,
  value: T,
  ttlMs: number,
  maxEntries: number = MAX_CACHE_ENTRIES,
): void {
  const now = Date.now();
  cache.delete(key);
  if (cache.size >= maxEntries) {
    for (const [k, entry] of cache) {
      if (entry.expiresAt <= now) cache.delete(k);
    }
  }
  while (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, { expiresAt: now + ttlMs, value });
}

function extractApiErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as Record<string, unknown>;
  if (typeof record.status === "number") return record.status;
  if (typeof record.code === "number") return record.code;
  const response = record.response;
  if (response && typeof response === "object") {
    const status = (response as Record<string, unknown>).status;
    if (typeof status === "number") return status;
  }
  return undefined;
}

function extractApiErrorReason(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as Record<string, unknown>;
  const directErrors = record.errors;
  if (
    Array.isArray(directErrors) &&
    directErrors[0] &&
    typeof directErrors[0] === "object"
  ) {
    const reason = (directErrors[0] as Record<string, unknown>).reason;
    if (typeof reason === "string") return reason;
  }
  const response = record.response;
  if (response && typeof response === "object") {
    const data = (response as Record<string, unknown>).data;
    if (data && typeof data === "object") {
      const errorObj = (data as Record<string, unknown>).error;
      if (errorObj && typeof errorObj === "object") {
        const nestedErrors = (errorObj as Record<string, unknown>).errors;
        if (
          Array.isArray(nestedErrors) &&
          nestedErrors[0] &&
          typeof nestedErrors[0] === "object"
        ) {
          const reason = (nestedErrors[0] as Record<string, unknown>).reason;
          if (typeof reason === "string") return reason;
        }
      }
    }
  }
  return undefined;
}

function sanitizeErrorMessage(message: string): string {
  const redacted = message
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(
      /((?:access_token|refresh_token|client_secret|key)=)[^&\s"']+/gi,
      "$1[REDACTED]",
    )
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .trim();
  if (redacted.length <= MAX_ERROR_MESSAGE_LENGTH) return redacted;
  return `${redacted.slice(0, MAX_ERROR_MESSAGE_LENGTH)}...`;
}

export class AuthError extends Error {}

export class QuotaError extends Error {}

function readTokens(): Record<string, unknown> | null {
  const path = tokenFilePath();
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function createOAuthClient(): OAuth2Client {
  const { CLIENT_ID, CLIENT_SECRET } = process.env as Record<string, string>;
  const client = new OAuth2Client({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  });
  const tokens = readTokens();
  if (!tokens) {
    throw new AuthError(
      "Not authenticated. Run `youtube-personal-feed-auth` once to connect your YouTube account.",
    );
  }
  client.setCredentials(
    tokens as Parameters<OAuth2Client["setCredentials"]>[0],
  );
  client.on("tokens", (newTokens) => {
    const existing = readTokens() ?? {};
    persistTokens({ ...existing, ...newTokens });
  });
  return client;
}

export function persistTokens(
  tokens: Record<string, unknown>,
  targetPath: string = tokenFilePath(),
): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch {}
  }
  const tmpPath = join(
    dir,
    `.token.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmpPath, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

export class YouTubeClient {
  auth: OAuth2Client;
  private youtube: youtube_v3.Youtube;
  private subscriptionsCache: SubscriptionsCacheState | null = null;
  private subscriptionsInFlight: Promise<void> = Promise.resolve();
  private playlistCache = new Map<string, CacheEntry<PlaylistCacheValue>>();
  private playlistInFlight = new Map<
    string,
    { targetMax: number; promise: Promise<FeedVideo[]> }
  >();
  private videoCache = new Map<string, CacheEntry<VideoDetail>>();
  private videoInFlight = new Map<string, Promise<VideoDetail>>();

  constructor(auth: OAuth2Client, youtubeClient?: youtube_v3.Youtube) {
    this.auth = auth;
    this.youtube =
      youtubeClient ?? youtube({ version: "v3", auth: this.auth as never });
  }

  private get api() {
    return this.youtube;
  }

  public static mapError(err: unknown): never {
    const reason = extractApiErrorReason(err);
    const status = extractApiErrorStatus(err);
    if (status === 401 || (reason && AUTH_ERROR_REASONS.has(reason))) {
      throw new AuthError(
        "YouTube authorization failed or was revoked. Re-run `youtube-personal-feed-auth` (or `npm run auth`).",
      );
    }
    if (reason && QUOTA_ERROR_REASONS.has(reason)) {
      throw new QuotaError(
        "YouTube API quota exceeded (default 10,000 units/day). Wait until tomorrow or request more quota.",
      );
    }
    if (reason && ACCESS_DENIED_REASONS.has(reason)) {
      throw new Error(`YouTube API access denied (${reason}).`);
    }
    const message = err instanceof Error ? err.message : String(err);
    if (reason) {
      throw new Error(
        `YouTube API error (${reason}): ${sanitizeErrorMessage(message)}`,
      );
    }
    if (/(quotaExceeded|quota exceeded|dailyLimitExceeded)/i.test(message)) {
      throw new QuotaError(
        "YouTube API quota exceeded (default 10,000 units/day). Wait until tomorrow or request more quota.",
      );
    }
    if (
      /(accessNotConfigured|playlistItemsNotAccessible|insufficientPermissions)/i.test(
        message,
      )
    ) {
      throw new Error(
        `YouTube API access denied: ${sanitizeErrorMessage(message)}`,
      );
    }
    if (/\b403\b/.test(message)) {
      throw new QuotaError(
        "YouTube API quota exceeded (default 10,000 units/day). Wait until tomorrow or request more quota.",
      );
    }
    if (/(invalid_grant|Invalid Credentials|\b401\b)/i.test(message)) {
      throw new AuthError(
        "YouTube authorization failed or was revoked. Re-run `youtube-personal-feed-auth` (or `npm run auth`).",
      );
    }
    throw new Error(`YouTube API error: ${sanitizeErrorMessage(message)}`);
  }

  async listSubscriptions(
    maxResults = 50,
    query?: string,
  ): Promise<SubscriptionItem[]> {
    const q = query ? query.toLowerCase() : undefined;
    const task = this.subscriptionsInFlight.then(() =>
      this.ensureSubscriptionsLoaded(maxResults, q),
    );
    this.subscriptionsInFlight = task.then(
      () => undefined,
      () => undefined,
    );
    const items = await task;
    if (q) {
      return items
        .filter((s) => s.title.toLowerCase().includes(q))
        .slice(0, maxResults);
    }
    return items.slice(0, maxResults);
  }

  private async ensureSubscriptionsLoaded(
    maxResults: number,
    q: string | undefined,
  ): Promise<SubscriptionItem[]> {
    const now = Date.now();
    const existing = this.subscriptionsCache;
    const state: SubscriptionsCacheState =
      existing && existing.expiresAt > now
        ? existing
        : {
            expiresAt: now + SUBSCRIPTIONS_TTL_MS,
            items: [],
            seenChannelIds: new Set<string>(),
            seenPageTokens: new Set<string>(),
            pagesFetched: 0,
            complete: false,
          };

    let matchedCount = q
      ? state.items.reduce(
          (count, s) => count + (s.title.toLowerCase().includes(q) ? 1 : 0),
          0,
        )
      : state.items.length;

    while (!state.complete && matchedCount < maxResults) {
      const res = await this.api.subscriptions
        .list({
          part: ["snippet"],
          mine: true,
          maxResults: 50,
          pageToken: state.nextPageToken,
          fields: SUBSCRIPTIONS_FIELDS,
        })
        .catch(YouTubeClient.mapError);

      for (const s of res.data.items ?? []) {
        const snippet = s.snippet;
        if (!snippet) continue;
        const channelId = snippet.resourceId?.channelId;
        if (!channelId || state.seenChannelIds.has(channelId)) continue;
        state.seenChannelIds.add(channelId);
        const item: SubscriptionItem = {
          channelId,
          title: snippet.title ?? "(untitled)",
          handle: null,
          description: snippet.description ?? "",
          thumbnailUrl: snippet.thumbnails?.default?.url ?? null,
          publishedAt: snippet.publishedAt ?? null,
          channelUrl: `https://www.youtube.com/channel/${encodeURIComponent(channelId)}`,
        };
        state.items.push(item);
        if (!q || item.title.toLowerCase().includes(q)) {
          matchedCount += 1;
        }
      }

      state.pagesFetched += 1;
      const next = res.data.nextPageToken ?? undefined;
      if (
        !next ||
        state.seenPageTokens.has(next) ||
        state.pagesFetched >= MAX_SUBSCRIPTION_PAGES
      ) {
        state.nextPageToken = undefined;
        state.complete = true;
      } else {
        state.seenPageTokens.add(next);
        state.nextPageToken = next;
      }
      this.subscriptionsCache = state;
    }

    return state.items;
  }

  async listUploads(
    channelId: string,
    maxResults = 15,
    forceRefresh = false,
  ): Promise<FeedVideo[]> {
    const playlistId = uploadsPlaylistId(channelId);
    return this.listPlaylist(playlistId, maxResults, forceRefresh);
  }

  async listPlaylist(
    playlistId: string,
    maxResults = 15,
    forceRefresh = false,
  ): Promise<FeedVideo[]> {
    const key = playlistId;
    const targetMax = Math.min(maxResults, 50);
    if (!forceRefresh) {
      const cached = getFreshCache(this.playlistCache, key);
      if (
        cached &&
        (cached.exhausted ||
          cached.fetchedMax >= targetMax ||
          cached.items.length >= targetMax)
      ) {
        return cached.items.slice(0, maxResults);
      }
      const pending = this.playlistInFlight.get(key);
      if (pending && pending.targetMax >= targetMax) {
        const items = await pending.promise;
        return items.slice(0, maxResults);
      }
    }

    const promise = (async () => {
      const out: FeedVideo[] = [];
      const res = await this.api.playlistItems
        .list({
          part: ["snippet", "contentDetails"],
          playlistId,
          maxResults: targetMax,
          fields: PLAYLIST_ITEMS_FIELDS,
        })
        .catch(YouTubeClient.mapError);
      for (const item of res.data.items ?? []) {
        const videoId = item.contentDetails?.videoId;
        const snippet = item.snippet;
        if (!videoId || !snippet) continue;
        const channelId =
          snippet.videoOwnerChannelId ?? snippet.channelId ?? "";
        out.push({
          videoId,
          title: snippet.title ?? "(untitled)",
          channelId,
          channelTitle:
            snippet.videoOwnerChannelTitle ?? snippet.channelTitle ?? channelId,
          publishedAt: snippet.publishedAt ?? "",
          videoUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
          description: snippet.description ?? undefined,
        });
      }
      const unique = dedupeByVideoId(out);
      const exhausted = !res.data.nextPageToken;
      const existing = !forceRefresh
        ? getFreshCache(this.playlistCache, key)
        : undefined;
      if (
        !existing ||
        unique.length >= existing.items.length ||
        targetMax >= existing.fetchedMax
      ) {
        setBoundedCache(
          this.playlistCache,
          key,
          { items: unique, fetchedMax: targetMax, exhausted },
          UPLOADS_TTL_MS,
        );
      }
      return unique;
    })();

    const currentInFlight = this.playlistInFlight.get(key);
    if (!currentInFlight || targetMax >= currentInFlight.targetMax) {
      this.playlistInFlight.set(key, { targetMax, promise });
    }
    try {
      const items = await promise;
      return items.slice(0, maxResults);
    } finally {
      if (this.playlistInFlight.get(key)?.promise === promise) {
        this.playlistInFlight.delete(key);
      }
    }
  }

  async getLikedVideos(
    maxResults = 15,
    forceRefresh = false,
  ): Promise<FeedVideo[]> {
    return this.listPlaylist("LL", maxResults, forceRefresh);
  }

  async getVideoDetail(videoId: string): Promise<VideoDetail> {
    const cached = getFreshCache(this.videoCache, videoId);
    if (cached) return cached;

    const pending = this.videoInFlight.get(videoId);
    if (pending) return pending;

    const promise = (async () => {
      const res = await this.api.videos
        .list({
          part: ["snippet", "contentDetails", "statistics"],
          id: [videoId],
          fields: VIDEO_DETAIL_FIELDS,
        })
        .catch(YouTubeClient.mapError);
      const item = res.data.items?.[0];
      if (!item) throw new Error(`Video not found: ${videoId}`);
      const snippet = item.snippet;
      const detail: VideoDetail = {
        videoId,
        title: snippet?.title ?? "(untitled)",
        channelId: snippet?.channelId ?? "",
        channelTitle: snippet?.channelTitle ?? "",
        publishedAt: snippet?.publishedAt ?? "",
        videoUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        channelUrl: snippet?.channelId
          ? `https://www.youtube.com/channel/${encodeURIComponent(snippet.channelId)}`
          : "",
        description: snippet?.description ?? undefined,
        duration: item.contentDetails?.duration ?? null,
        viewCount: item.statistics?.viewCount ?? null,
        likeCount: item.statistics?.likeCount ?? null,
        commentCount: item.statistics?.commentCount ?? null,
        liveBroadcastContent: snippet?.liveBroadcastContent ?? "none",
      };
      setBoundedCache(this.videoCache, videoId, detail, UPLOADS_TTL_MS);
      return detail;
    })();

    this.videoInFlight.set(videoId, promise);
    try {
      return await promise;
    } finally {
      if (this.videoInFlight.get(videoId) === promise) {
        this.videoInFlight.delete(videoId);
      }
    }
  }

  /**
   * Builds a subscription feed: aggregates recent uploads across subscribed
   * channels, sorts by publication date (newest first), deduplicates, and
   * limits to the requested count.
   *
   * Quota cost (YouTube Data API v3, approx. per call with default 15 uploads
   * per channel and 500 max subscriptions):
   *   - subscriptions.list: 1 unit per page (up to ~10 pages for 500 subs;
   *     skipped when channelIdFilter is provided)
   *   - playlistItems.list: 1 unit per channel (bounded sliding concurrency of 10)
   *
   * Default 10,000 units/day quota supports roughly hundreds of feed builds.
   */
  async buildFeed(
    limit: number,
    sinceDays: number | null,
    channelIdFilter?: string,
  ): Promise<FeedVideo[]> {
    const since =
      sinceDays != null ? Date.now() - sinceDays * 24 * 60 * 60 * 1000 : null;
    const channelIds = channelIdFilter
      ? [channelIdFilter]
      : (await this.listSubscriptions(500)).map((s) => s.channelId);

    const uploadsByChannel: FeedVideo[][] = Array.from(
      { length: channelIds.length },
      () => [],
    );
    let cursor = 0;
    let fatalError: unknown = null;

    const workerCount = Math.min(FEED_CONCURRENCY, channelIds.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (fatalError === null) {
          const idx = cursor;
          if (idx >= channelIds.length) break;
          cursor += 1;
          const channelId = channelIds[idx];
          if (!channelId) continue;
          try {
            uploadsByChannel[idx] = await this.listUploads(channelId, 15);
          } catch (err) {
            if (err instanceof AuthError || err instanceof QuotaError) {
              fatalError ??= err;
              break;
            }
          }
        }
      }),
    );
    if (fatalError !== null) {
      throw fatalError;
    }

    const byVideoId = new Map<
      string,
      { video: FeedVideo; timestamp: number }
    >();
    for (const uploads of uploadsByChannel) {
      for (const video of uploads) {
        const parsed = Date.parse(video.publishedAt);
        if (since !== null && !(parsed >= since)) continue;
        const timestamp = Number.isNaN(parsed)
          ? Number.MIN_SAFE_INTEGER
          : parsed;
        const existing = byVideoId.get(video.videoId);
        if (!existing || timestamp > existing.timestamp) {
          byVideoId.set(video.videoId, { video, timestamp });
        }
      }
    }

    const ranked = Array.from(byVideoId.values());
    ranked.sort((a, b) =>
      b.timestamp > a.timestamp ? 1 : b.timestamp < a.timestamp ? -1 : 0,
    );
    return ranked.slice(0, limit).map((entry) => entry.video);
  }
}

export function dedupeByVideoId(videos: FeedVideo[]): FeedVideo[] {
  const seen = new Set<string>();
  const out: FeedVideo[] = [];
  for (const v of videos) {
    if (seen.has(v.videoId)) continue;
    seen.add(v.videoId);
    out.push(v);
  }
  return out;
}

export function createClient(): YouTubeClient {
  loadEnv();
  if (!process.env.CLIENT_ID || !process.env.CLIENT_SECRET) {
    throw new AuthError(
      "Missing Google OAuth credentials. 1. Create a Desktop OAuth client in Google Cloud Console (see README.md). 2. Set CLIENT_ID and CLIENT_SECRET in the environment, .env, or ~/.config/youtube-personal-mcp/.env.",
    );
  }
  const auth = createOAuthClient();
  return new YouTubeClient(auth);
}

export { readTokens };
