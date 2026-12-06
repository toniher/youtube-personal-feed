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
import { google } from "googleapis";
import { loadEnv, tokenFilePath } from "./config.js";
import type { FeedVideo, SubscriptionItem, VideoDetail } from "./types.js";

const SUBSCRIPTIONS_TTL_MS = 30 * 60 * 1000;
const UPLOADS_TTL_MS = 10 * 60 * 1000;
export const MAX_CACHE_ENTRIES = 500;
export const MAX_SUBSCRIPTION_PAGES = 50;
const MAX_ERROR_MESSAGE_LENGTH = 300;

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

type OAuth2Client = InstanceType<typeof google.auth.OAuth2>;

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
  const client = new google.auth.OAuth2({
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
  private youtube: ReturnType<typeof google.youtube>;
  private subscriptionsCache: CacheEntry<SubscriptionItem[]> | null = null;
  private playlistCache = new Map<string, CacheEntry<FeedVideo[]>>();
  private videoCache = new Map<string, CacheEntry<VideoDetail>>();

  constructor(auth: OAuth2Client, youtube?: ReturnType<typeof google.youtube>) {
    this.auth = auth;
    this.youtube =
      youtube ?? google.youtube({ version: "v3", auth: this.auth as never });
  }

  private get api() {
    return this.youtube;
  }

  public static mapError(err: unknown): never {
    const reason = extractApiErrorReason(err);
    if (reason && QUOTA_ERROR_REASONS.has(reason)) {
      throw new QuotaError(
        "YouTube API quota exceeded (default 10,000 units/day). Wait until tomorrow or request more quota.",
      );
    }
    if (reason && ACCESS_DENIED_REASONS.has(reason)) {
      throw new Error(`YouTube API access denied (${reason}).`);
    }
    const message = err instanceof Error ? err.message : String(err);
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
    const fresh =
      this.subscriptionsCache && this.subscriptionsCache.expiresAt > Date.now();
    let items: SubscriptionItem[];
    if (fresh) {
      items = this.subscriptionsCache!.value;
    } else {
      items = await this.fetchAllSubscriptions();
      this.subscriptionsCache = {
        expiresAt: Date.now() + SUBSCRIPTIONS_TTL_MS,
        value: items,
      };
    }
    if (query) {
      const q = query.toLowerCase();
      items = items.filter((s) => s.title.toLowerCase().includes(q));
    }
    return items.slice(0, maxResults);
  }

  private async fetchAllSubscriptions(): Promise<SubscriptionItem[]> {
    const out: SubscriptionItem[] = [];
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const res = await this.api.subscriptions
        .list({
          part: ["snippet"],
          mine: true,
          maxResults: 50,
          pageToken,
        })
        .catch(YouTubeClient.mapError);
      for (const s of res.data.items ?? []) {
        const snippet = s.snippet;
        if (!snippet) continue;
        const channelId = snippet.resourceId?.channelId;
        if (!channelId) continue;
        out.push({
          channelId,
          title: snippet.title ?? "(untitled)",
          handle: null,
          description: snippet.description ?? "",
          thumbnailUrl: snippet.thumbnails?.default?.url ?? null,
          publishedAt: snippet.publishedAt ?? null,
          channelUrl: `https://www.youtube.com/channel/${encodeURIComponent(channelId)}`,
        });
      }
      pages += 1;
      const next = res.data.nextPageToken ?? undefined;
      if (
        !next ||
        seenPageTokens.has(next) ||
        pages >= MAX_SUBSCRIPTION_PAGES
      ) {
        break;
      }
      seenPageTokens.add(next);
      pageToken = next;
    } while (pageToken);
    return out;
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
    const cached = this.playlistCache.get(key);
    if (!forceRefresh && cached) {
      if (cached.expiresAt > Date.now()) {
        return cached.value.slice(0, maxResults);
      }
      this.playlistCache.delete(key);
    }
    const out: FeedVideo[] = [];
    const res = await this.api.playlistItems
      .list({
        part: ["snippet", "contentDetails"],
        playlistId,
        maxResults: Math.min(maxResults, 50),
      })
      .catch(YouTubeClient.mapError);
    for (const item of res.data.items ?? []) {
      const videoId = item.contentDetails?.videoId;
      const snippet = item.snippet;
      if (!videoId || !snippet) continue;
      const channelId = snippet.videoOwnerChannelId ?? snippet.channelId ?? "";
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
    setBoundedCache(this.playlistCache, key, unique, UPLOADS_TTL_MS);
    return unique.slice(0, maxResults);
  }

  async getLikedVideos(
    maxResults = 15,
    forceRefresh = false,
  ): Promise<FeedVideo[]> {
    return this.listPlaylist("LL", maxResults, forceRefresh);
  }

  async getVideoDetail(videoId: string): Promise<VideoDetail> {
    const cached = this.videoCache.get(videoId);
    if (cached) {
      if (cached.expiresAt > Date.now()) return cached.value;
      this.videoCache.delete(videoId);
    }

    const res = await this.api.videos
      .list({
        part: ["snippet", "contentDetails", "statistics"],
        id: [videoId],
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
  }

  /**
   * Builds a subscription feed: aggregates recent uploads across subscribed
   * channels, sorts by publication date (newest first), deduplicates, and
   * limits to the requested count.
   *
   * Quota cost (YouTube Data API v3, approx. per call with default 15 uploads
   * per channel and 500 max subscriptions):
   *   - subscriptions.list: 1 unit per page (up to ~10 pages for 500 subs)
   *   - playlistItems.list: 1 unit per channel (10 channels per batch,
   *     bounded concurrency; channels beyond the first 10 share results)
   *
   * Default 10,000 units/day quota supports roughly hundreds of feed builds.
   * Each channel beyond the first batch of 10 adds ~1 unit.
   */
  async buildFeed(
    limit: number,
    sinceDays: number | null,
    channelIdFilter?: string,
  ): Promise<FeedVideo[]> {
    const since =
      sinceDays != null ? Date.now() - sinceDays * 24 * 60 * 60 * 1000 : null;
    const subscriptions = await this.listSubscriptions(500);
    let channels = subscriptions;
    if (channelIdFilter) {
      channels = subscriptions.filter((s) => s.channelId === channelIdFilter);
      if (channels.length === 0) {
        channels = [
          {
            channelId: channelIdFilter,
            title: "",
            handle: null,
            description: "",
            thumbnailUrl: null,
            publishedAt: null,
            channelUrl: "",
          },
        ];
      }
    }
    const uploadsByChannel: FeedVideo[][] = [];
    for (let start = 0; start < channels.length; start += 10) {
      const batch = channels.slice(start, start + 10);
      const uploads = await Promise.all(
        batch.map(async (sub) => {
          try {
            return await this.listUploads(sub.channelId, 15);
          } catch {
            return [];
          }
        }),
      );
      uploadsByChannel.push(...uploads);
    }
    const all = uploadsByChannel
      .flat()
      .filter(
        (video) => !since || new Date(video.publishedAt).getTime() >= since,
      );
    all.sort(
      (a, b) =>
        new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime(),
    );
    return dedupeByVideoId(all).slice(0, limit);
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
