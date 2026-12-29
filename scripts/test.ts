import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert";
import { buildBrowserCommand, isValidOAuthState } from "../src/auth.js";
import { loadEnv } from "../src/config.js";
import {
  queryInputSchema,
  youtubeIdInputSchema,
  type FeedVideo,
} from "../src/types.js";
import {
  AuthError,
  dedupeByVideoId,
  FEED_CONCURRENCY,
  MAX_CACHE_ENTRIES,
  MAX_SUBSCRIPTION_PAGES,
  persistTokens,
  PLAYLIST_ITEMS_FIELDS,
  QuotaError,
  SUBSCRIPTIONS_FIELDS,
  uploadsPlaylistId,
  VIDEO_DETAIL_FIELDS,
  YouTubeClient,
} from "../src/youtube.js";

function video(videoId: string, title: string): FeedVideo {
  return {
    videoId,
    title,
    channelId: "UC123",
    channelTitle: "Channel",
    publishedAt: "2026-01-01T00:00:00Z",
    videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

// ---------------------------------------------------------------------------
// dedupeByVideoId
// ---------------------------------------------------------------------------

test("dedupeByVideoId returns empty array for empty input", () => {
  assert.deepStrictEqual(dedupeByVideoId([]), []);
});

test("dedupeByVideoId returns same array when no duplicates", () => {
  const input = [video("a", "A"), video("b", "B"), video("c", "C")];
  assert.deepStrictEqual(dedupeByVideoId(input), input);
});

test("dedupeByVideoId keeps first occurrence and removes later duplicates", () => {
  const input = [
    video("a", "A"),
    video("b", "B"),
    video("a", "A again"),
    video("c", "C"),
    video("b", "B again"),
  ];
  assert.deepStrictEqual(dedupeByVideoId(input), [
    video("a", "A"),
    video("b", "B"),
    video("c", "C"),
  ]);
});

test("dedupeByVideoId with all duplicates returns single item", () => {
  const input = [video("a", "A"), video("a", "A again"), video("a", "A third")];
  assert.deepStrictEqual(dedupeByVideoId(input), [video("a", "A")]);
});

// ---------------------------------------------------------------------------
// uploadsPlaylistId (UC -> UU conversion)
// ---------------------------------------------------------------------------

test("uploadsPlaylistId converts UC channel ID to UU playlist ID", () => {
  assert.strictEqual(uploadsPlaylistId("UC123456"), "UU123456");
});

test("uploadsPlaylistId preserves non-UC IDs unchanged", () => {
  assert.strictEqual(uploadsPlaylistId("PLabcdef"), "PLabcdef");
  assert.strictEqual(uploadsPlaylistId("LL"), "LL");
  assert.strictEqual(uploadsPlaylistId("UU123456"), "UU123456");
});

// ---------------------------------------------------------------------------
// YouTubeClient.mapError
// ---------------------------------------------------------------------------

test("mapError throws QuotaError for quotaExceeded", () => {
  assert.throws(
    () => YouTubeClient.mapError(new Error("quotaExceeded")),
    (err: Error) => err.constructor.name === "QuotaError",
  );
});

test("mapError throws QuotaError for 'quota exceeded'", () => {
  assert.throws(
    () => YouTubeClient.mapError(new Error("quota exceeded daily limit")),
    (err: Error) => err.constructor.name === "QuotaError",
  );
});

test("mapError throws QuotaError for 403", () => {
  assert.throws(
    () => YouTubeClient.mapError(new Error("HTTP 403 Forbidden")),
    (err: Error) => err.constructor.name === "QuotaError",
  );
});

test("mapError throws AuthError for invalid_grant", () => {
  assert.throws(
    () => YouTubeClient.mapError(new Error("invalid_grant")),
    (err: Error) => err.constructor.name === "AuthError",
  );
});

test("mapError throws AuthError for 'Invalid Credentials'", () => {
  assert.throws(
    () => YouTubeClient.mapError(new Error("Invalid Credentials")),
    (err: Error) => err.constructor.name === "AuthError",
  );
});

test("mapError throws AuthError for 401", () => {
  assert.throws(
    () => YouTubeClient.mapError(new Error("HTTP 401 Unauthorized")),
    (err: Error) => err.constructor.name === "AuthError",
  );
});

test("mapError throws generic Error for unknown errors", () => {
  assert.throws(
    () => YouTubeClient.mapError(new Error("network failure")),
    (err: Error) =>
      err instanceof Error &&
      err.message.startsWith("YouTube API error: network failure"),
  );
});

test("mapError handles non-Error values", () => {
  assert.throws(
    () => YouTubeClient.mapError("raw string error"),
    (err: Error) => err.message === "YouTube API error: raw string error",
  );
});

// ---------------------------------------------------------------------------
// Cache behavior (listPlaylist / listUploads)
// ---------------------------------------------------------------------------

test("listPlaylist caches results and serves from cache on second call", async (t) => {
  const listMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          contentDetails: { videoId: "vid1" },
          snippet: {
            title: "Video 1",
            videoOwnerChannelId: "UCchan",
            videoOwnerChannelTitle: "Channel",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
      ],
    },
  }));

  const youtube = {
    playlistItems: { list: listMock },
  } as unknown as import("@googleapis/youtube").youtube_v3.Youtube;
  const auth = {} as never;
  const client = new YouTubeClient(auth, youtube);

  const first = await client.listPlaylist("PL123", 15);
  const second = await client.listPlaylist("PL123", 15);

  assert.strictEqual(listMock.mock.callCount(), 1);
  assert.deepStrictEqual(first, second);
});

test("listPlaylist bypasses cache when forceRefresh is true", async (t) => {
  const listMock = t.mock.fn(async () => ({ data: { items: [] } }));

  const youtube = {
    playlistItems: { list: listMock },
  } as unknown as import("@googleapis/youtube").youtube_v3.Youtube;
  const auth = {} as never;
  const client = new YouTubeClient(auth, youtube);

  await client.listPlaylist("PL123", 15);
  await client.listPlaylist("PL123", 15, true);

  assert.strictEqual(listMock.mock.callCount(), 2);
});

test("listUploads converts UC channel ID to UU playlist ID", async (t) => {
  const listMock = t.mock.fn(async () => ({ data: { items: [] } }));

  const youtube = {
    playlistItems: { list: listMock },
  } as unknown as import("@googleapis/youtube").youtube_v3.Youtube;
  const auth = {} as never;
  const client = new YouTubeClient(auth, youtube);

  await client.listUploads("UCabc123", 15);

  assert.strictEqual(listMock.mock.callCount(), 1);
  const call0 = listMock.mock.calls[0] as { arguments: unknown[] };
  const args = call0.arguments[0] as Record<string, unknown>;
  assert.strictEqual(args.playlistId, "UUabc123");
});

// ---------------------------------------------------------------------------
// buildFeed (sorting, filtering, dedupe, limit)
// ---------------------------------------------------------------------------

test("buildFeed sorts videos by publishedAt descending", async (t) => {
  const subsMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          snippet: {
            title: "Channel 1",
            resourceId: { channelId: "UC1" },
            description: "",
            thumbnails: { default: { url: null } },
            publishedAt: null,
          },
        },
        {
          snippet: {
            title: "Channel 2",
            resourceId: { channelId: "UC2" },
            description: "",
            thumbnails: { default: { url: null } },
            publishedAt: null,
          },
        },
      ],
      nextPageToken: undefined,
    },
  }));

  const uploadsMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          contentDetails: { videoId: "vid-old" },
          snippet: {
            title: "Old",
            videoOwnerChannelId: "UC1",
            videoOwnerChannelTitle: "Channel",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
        {
          contentDetails: { videoId: "vid-new" },
          snippet: {
            title: "New",
            videoOwnerChannelId: "UC2",
            videoOwnerChannelTitle: "Channel",
            publishedAt: "2026-06-01T00:00:00Z",
          },
        },
      ],
    },
  }));

  const youtube = {
    subscriptions: { list: subsMock as never },
    playlistItems: { list: uploadsMock as never },
  } as unknown as import("@googleapis/youtube").youtube_v3.Youtube;
  const auth = {} as never;
  const client = new YouTubeClient(auth, youtube);

  const result = await client.buildFeed(50, null);
  const titles = result.map((v) => v.title);

  assert.ok(
    titles.indexOf("New") < titles.indexOf("Old"),
    "New video should appear before Old video",
  );
});

test("buildFeed filters by sinceDays", async (t) => {
  const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  const newDate = new Date().toISOString();

  const subsMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          snippet: {
            title: "Channel 1",
            resourceId: { channelId: "UC1" },
            description: "",
            thumbnails: { default: { url: null } },
            publishedAt: null,
          },
        },
      ],
      nextPageToken: undefined,
    },
  }));

  const uploadsMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          contentDetails: { videoId: "vid-old" },
          snippet: {
            title: "Old",
            videoOwnerChannelId: "UC1",
            videoOwnerChannelTitle: "Channel",
            publishedAt: oldDate,
          },
        },
        {
          contentDetails: { videoId: "vid-new" },
          snippet: {
            title: "New",
            videoOwnerChannelId: "UC1",
            videoOwnerChannelTitle: "Channel",
            publishedAt: newDate,
          },
        },
      ],
    },
  }));

  const youtube = {
    subscriptions: { list: subsMock as never },
    playlistItems: { list: uploadsMock as never },
  } as unknown as import("@googleapis/youtube").youtube_v3.Youtube;
  const auth = {} as never;
  const client = new YouTubeClient(auth, youtube);

  const result = await client.buildFeed(50, 7);
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0]!.title, "New");
});

test("buildFeed limits results to the requested limit", async (t) => {
  const subsMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          snippet: {
            title: "Channel 1",
            resourceId: { channelId: "UC1" },
            description: "",
            thumbnails: { default: { url: null } },
            publishedAt: null,
          },
        },
      ],
      nextPageToken: undefined,
    },
  }));

  const uploadsMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          contentDetails: { videoId: "v1" },
          snippet: {
            title: "V1",
            videoOwnerChannelId: "UC1",
            videoOwnerChannelTitle: "Channel",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
        {
          contentDetails: { videoId: "v2" },
          snippet: {
            title: "V2",
            videoOwnerChannelId: "UC1",
            videoOwnerChannelTitle: "Channel",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
        {
          contentDetails: { videoId: "v3" },
          snippet: {
            title: "V3",
            videoOwnerChannelId: "UC1",
            videoOwnerChannelTitle: "Channel",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
      ],
    },
  }));

  const youtube = {
    subscriptions: { list: subsMock as never },
    playlistItems: { list: uploadsMock as never },
  } as unknown as import("@googleapis/youtube").youtube_v3.Youtube;
  const auth = {} as never;
  const client = new YouTubeClient(auth, youtube);

  const result = await client.buildFeed(2, null);
  assert.strictEqual(result.length, 2);
});

test("buildFeed deduplicates videos across channels", async (t) => {
  const subsMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          snippet: {
            title: "Channel 1",
            resourceId: { channelId: "UC1" },
            description: "",
            thumbnails: { default: { url: null } },
            publishedAt: null,
          },
        },
        {
          snippet: {
            title: "Channel 2",
            resourceId: { channelId: "UC2" },
            description: "",
            thumbnails: { default: { url: null } },
            publishedAt: null,
          },
        },
      ],
      nextPageToken: undefined,
    },
  }));

  const uploadsMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          contentDetails: { videoId: "shared" },
          snippet: {
            title: "Shared",
            videoOwnerChannelId: "UC1",
            videoOwnerChannelTitle: "Channel",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
        {
          contentDetails: { videoId: "unique" },
          snippet: {
            title: "Unique",
            videoOwnerChannelId: "UC1",
            videoOwnerChannelTitle: "Channel",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
      ],
    },
  }));

  const youtube = {
    subscriptions: { list: subsMock as never },
    playlistItems: { list: uploadsMock as never },
  } as unknown as import("@googleapis/youtube").youtube_v3.Youtube;
  const auth = {} as never;
  const client = new YouTubeClient(auth, youtube);

  const result = await client.buildFeed(50, null);
  const ids = result.map((v) => v.videoId);
  assert.strictEqual(ids.filter((id) => id === "shared").length, 1);
});

// ---------------------------------------------------------------------------
// listSubscriptions query filter
// ---------------------------------------------------------------------------

test("listSubscriptions filters by query case-insensitively", async (t) => {
  const listMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          snippet: {
            title: "Running Club",
            resourceId: { channelId: "UC1" },
            description: "A running club",
            thumbnails: { default: { url: "http://example.com/thumb.jpg" } },
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
        {
          snippet: {
            title: "Cooking Show",
            resourceId: { channelId: "UC2" },
            description: "A cooking show",
            thumbnails: { default: { url: "http://example.com/thumb.jpg" } },
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
      ],
      nextPageToken: undefined,
    },
  }));

  const youtube = {
    subscriptions: { list: listMock },
  } as unknown as import("@googleapis/youtube").youtube_v3.Youtube;
  const auth = {} as never;
  const client = new YouTubeClient(auth, youtube);

  const result = await client.listSubscriptions(50, "running");
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0]!.title, "Running Club");
});

// ---------------------------------------------------------------------------
// buildBrowserCommand (M2: safe cross-platform URL launch)
// ---------------------------------------------------------------------------

test("buildBrowserCommand uses rundll32 on win32 and preserves query params", () => {
  const authUrl =
    "https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&prompt=consent&client_id=abc";
  const [bin, args] = buildBrowserCommand(authUrl, "win32");
  assert.strictEqual(bin, "rundll32");
  assert.deepStrictEqual(args, ["url.dll,FileProtocolHandler", authUrl]);
});

test("buildBrowserCommand uses open on darwin and xdg-open on linux", () => {
  const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?a=1&b=2";
  assert.deepStrictEqual(buildBrowserCommand(authUrl, "darwin"), [
    "open",
    [authUrl],
  ]);
  assert.deepStrictEqual(buildBrowserCommand(authUrl, "linux"), [
    "xdg-open",
    [authUrl],
  ]);
});

test("buildBrowserCommand rejects non-HTTPS and malformed URLs", () => {
  assert.throws(
    () => buildBrowserCommand("http://example.com", "win32"),
    /non-HTTPS/i,
  );
  assert.throws(
    () => buildBrowserCommand("file:///C:/Windows/calc.exe", "win32"),
    /non-HTTPS/i,
  );
  assert.throws(
    () => buildBrowserCommand("javascript:alert(1)", "linux"),
    /non-HTTPS/i,
  );
  assert.throws(() => buildBrowserCommand("not a url", "win32"), TypeError);
});

// ---------------------------------------------------------------------------
// isValidOAuthState (M1: constant-time OAuth state verification)
// ---------------------------------------------------------------------------

test("isValidOAuthState accepts matching state and rejects mismatches", () => {
  const expected = "0123456789abcdef0123456789abcdef";
  assert.strictEqual(isValidOAuthState(expected, expected), true);
  assert.strictEqual(isValidOAuthState(null, expected), false);
  assert.strictEqual(isValidOAuthState("", expected), false);
  assert.strictEqual(isValidOAuthState("short", expected), false);
  assert.strictEqual(
    isValidOAuthState("0123456789abcdef0123456789abcde0", expected),
    false,
  );
});

// ---------------------------------------------------------------------------
// Input schemas (M3: boundary ID & query validation)
// ---------------------------------------------------------------------------

test("youtubeIdInputSchema accepts valid YouTube IDs and rejects delimiters", () => {
  for (const id of [
    "LL",
    "64wtzsSQx84",
    "UCJaGVXG4KgOUXUtcmAHAOdA",
    "PL_abc-123",
    "OLAK5uy_n0123456789abcdef",
  ]) {
    assert.strictEqual(youtubeIdInputSchema.safeParse(id).success, true);
  }
  for (const bad of [
    "",
    "a,b",
    "abc&foo=bar",
    "../etc/passwd",
    "id with spaces",
    "id?x=1",
    "a".repeat(129),
  ]) {
    assert.strictEqual(youtubeIdInputSchema.safeParse(bad).success, false);
  }
});

test("queryInputSchema enforces max length", () => {
  assert.strictEqual(queryInputSchema.safeParse("running club").success, true);
  assert.strictEqual(queryInputSchema.safeParse("a".repeat(200)).success, true);
  assert.strictEqual(
    queryInputSchema.safeParse("a".repeat(201)).success,
    false,
  );
});

// ---------------------------------------------------------------------------
// persistTokens (M4: atomic write & restrictive permissions)
// ---------------------------------------------------------------------------

test("persistTokens writes atomically with 0o700 dir and 0o600 file permissions", () => {
  const root = mkdtempSync(join(tmpdir(), "yt-personal-feed-test-"));
  try {
    const dir = join(root, "config");
    const tokenPath = join(dir, "token.json");
    persistTokens({ access_token: "first" }, tokenPath);

    assert.deepStrictEqual(JSON.parse(readFileSync(tokenPath, "utf8")), {
      access_token: "first",
    });
    assert.deepStrictEqual(readdirSync(dir), ["token.json"]);

    if (process.platform !== "win32") {
      assert.strictEqual(statSync(dir).mode & 0o777, 0o700);
      assert.strictEqual(statSync(tokenPath).mode & 0o777, 0o600);

      // Loosen existing permissions and verify overwrite re-tightens both.
      chmodSync(dir, 0o755);
      chmodSync(tokenPath, 0o644);
      persistTokens({ access_token: "second" }, tokenPath);

      assert.strictEqual(statSync(dir).mode & 0o777, 0o700);
      assert.strictEqual(statSync(tokenPath).mode & 0o777, 0o600);
      assert.deepStrictEqual(JSON.parse(readFileSync(tokenPath, "utf8")), {
        access_token: "second",
      });
      assert.deepStrictEqual(readdirSync(dir), ["token.json"]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Bounded caches, pagination limits & mapError sanitization (L4 / error handling)
// ---------------------------------------------------------------------------

test("mapError distinguishes structured non-quota 403 from QuotaError", () => {
  const err = Object.assign(new Error("Request failed with status code 403"), {
    errors: [{ reason: "playlistItemsNotAccessible" }],
  });
  assert.throws(
    () => YouTubeClient.mapError(err),
    (thrown: Error) =>
      thrown.constructor.name === "Error" &&
      thrown.message.includes("playlistItemsNotAccessible"),
  );
});

test("mapError redacts secrets and truncates oversized upstream messages", () => {
  const raw = `Upstream failed with Bearer secretToken123 client_secret=topsecret ${"x".repeat(500)}`;
  assert.throws(
    () => YouTubeClient.mapError(new Error(raw)),
    (thrown: Error) =>
      !thrown.message.includes("secretToken123") &&
      !thrown.message.includes("topsecret") &&
      thrown.message.includes("[REDACTED]") &&
      thrown.message.length <= 340,
  );
});

test("listSubscriptions stops on repeated nextPageToken and enforces page cap", async (t) => {
  const repeatedMock = t.mock.fn(async () => ({
    data: { items: [], nextPageToken: "same-token" },
  }));
  const client1 = new YouTubeClient(
    {} as never,
    { subscriptions: { list: repeatedMock } } as never,
  );
  await client1.listSubscriptions(50);
  assert.strictEqual(repeatedMock.mock.callCount(), 2);

  let page = 0;
  const infiniteMock = t.mock.fn(async () => {
    page += 1;
    return { data: { items: [], nextPageToken: `page-${page}` } };
  });
  const client2 = new YouTubeClient(
    {} as never,
    { subscriptions: { list: infiniteMock } } as never,
  );
  await client2.listSubscriptions(50);
  assert.strictEqual(infiniteMock.mock.callCount(), MAX_SUBSCRIPTION_PAGES);
});

test("videoCache evicts oldest entries beyond MAX_CACHE_ENTRIES", async (t) => {
  const videosMock = t.mock.fn(async ({ id }: { id: string[] }) => ({
    data: {
      items: [
        {
          snippet: {
            title: `Video ${id[0]}`,
            channelId: "UC1",
            channelTitle: "Chan",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
      ],
    },
  }));
  const client = new YouTubeClient(
    {} as never,
    { videos: { list: videosMock } } as never,
  );
  for (let i = 0; i <= MAX_CACHE_ENTRIES; i += 1) {
    await client.getVideoDetail(`vid_${i}`);
  }
  const callsBefore = videosMock.mock.callCount();
  // Most recent entry is still cached
  await client.getVideoDetail(`vid_${MAX_CACHE_ENTRIES}`);
  assert.strictEqual(videosMock.mock.callCount(), callsBefore);
  // Oldest entry (vid_0) was evicted and triggers a fresh fetch
  await client.getVideoDetail("vid_0");
  assert.strictEqual(videosMock.mock.callCount(), callsBefore + 1);
});

// ---------------------------------------------------------------------------
// High-impact performance behaviors (lazy pagination, filter shortcut, pool)
// ---------------------------------------------------------------------------

function makeSubPage(start: number, count: number, nextPageToken?: string) {
  return {
    data: {
      items: Array.from({ length: count }, (_, i) => {
        const n = start + i;
        return {
          snippet: {
            title: `Channel ${n}`,
            resourceId: { channelId: `UC${n}` },
            description: "",
            thumbnails: { default: { url: null } },
            publishedAt: null,
          },
        };
      }),
      nextPageToken,
    },
  };
}

test("listSubscriptions paginates lazily and resumes from cached nextPageToken", async (t) => {
  const listMock = t.mock.fn(async ({ pageToken }: { pageToken?: string }) => {
    if (!pageToken) return makeSubPage(1, 50, "page-2");
    if (pageToken === "page-2") return makeSubPage(51, 50, "page-3");
    return makeSubPage(101, 25, undefined);
  });
  const client = new YouTubeClient(
    {} as never,
    { subscriptions: { list: listMock } } as never,
  );

  const first10 = await client.listSubscriptions(10);
  assert.strictEqual(first10.length, 10);
  assert.strictEqual(listMock.mock.callCount(), 1);

  // Still satisfied by page 1 cache
  const first40 = await client.listSubscriptions(40);
  assert.strictEqual(first40.length, 40);
  assert.strictEqual(listMock.mock.callCount(), 1);

  // Resumes from page-2 without re-fetching page 1 or fetching page 3
  const first75 = await client.listSubscriptions(75);
  assert.strictEqual(first75.length, 75);
  assert.strictEqual(first75[74]?.channelId, "UC75");
  assert.strictEqual(listMock.mock.callCount(), 2);

  // Query for item on page 3 resumes from page-3
  const queried = await client.listSubscriptions(10, "channel 120");
  assert.strictEqual(queried.length, 1);
  assert.strictEqual(queried[0]?.channelId, "UC120");
  assert.strictEqual(listMock.mock.callCount(), 3);
});

test("listSubscriptions stops early for query once maxResults matches are found", async (t) => {
  const listMock = t.mock.fn(async ({ pageToken }: { pageToken?: string }) => {
    if (!pageToken) {
      return {
        data: {
          items: [
            {
              snippet: {
                title: "Tech One",
                resourceId: { channelId: "UC1" },
              },
            },
            {
              snippet: {
                title: "Cooking",
                resourceId: { channelId: "UC2" },
              },
            },
            {
              snippet: {
                title: "Tech Two",
                resourceId: { channelId: "UC3" },
              },
            },
          ],
          nextPageToken: "page-2",
        },
      };
    }
    return makeSubPage(10, 50, undefined);
  });
  const client = new YouTubeClient(
    {} as never,
    { subscriptions: { list: listMock } } as never,
  );

  const matches = await client.listSubscriptions(2, "tech");
  assert.strictEqual(matches.length, 2);
  assert.strictEqual(listMock.mock.callCount(), 1);
});

test("listSubscriptions serializes concurrent cold-cache requests", async (t) => {
  const listMock = t.mock.fn(async () => {
    await new Promise((r) => setTimeout(r, 10));
    return makeSubPage(1, 50, "page-2");
  });
  const client = new YouTubeClient(
    {} as never,
    { subscriptions: { list: listMock } } as never,
  );

  const [a, b] = await Promise.all([
    client.listSubscriptions(10),
    client.listSubscriptions(10),
  ]);
  assert.strictEqual(a.length, 10);
  assert.strictEqual(b.length, 10);
  assert.strictEqual(listMock.mock.callCount(), 1);
});

test("buildFeed with channelIdFilter skips subscriptions.list", async (t) => {
  const subsMock = t.mock.fn(async () => makeSubPage(1, 50, undefined));
  const uploadsMock = t.mock.fn(
    async ({ playlistId }: { playlistId: string }) => ({
      data: {
        items: [
          {
            contentDetails: { videoId: "vid-direct" },
            snippet: {
              title: `From ${playlistId}`,
              videoOwnerChannelId: "UCtarget",
              videoOwnerChannelTitle: "Target Channel",
              publishedAt: "2026-06-01T00:00:00Z",
            },
          },
        ],
      },
    }),
  );
  const client = new YouTubeClient(
    {} as never,
    {
      subscriptions: { list: subsMock },
      playlistItems: { list: uploadsMock },
    } as never,
  );

  const feed = await client.buildFeed(10, null, "UCtarget");
  assert.strictEqual(subsMock.mock.callCount(), 0);
  assert.strictEqual(uploadsMock.mock.callCount(), 1);
  assert.strictEqual(feed.length, 1);
  assert.strictEqual(feed[0]?.title, "From UUtarget");
});

test("buildFeed uses bounded sliding concurrency without per-batch blocking", async (t) => {
  const channelCount = 25;
  const subsMock = t.mock.fn(async () =>
    makeSubPage(0, channelCount, undefined),
  );

  let inFlight = 0;
  let maxInFlight = 0;
  let slowChannelDone = false;
  let startedPastFirstBatchWhileSlowActive = false;

  const uploadsMock = t.mock.fn(
    async ({ playlistId }: { playlistId: string }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const num = Number(playlistId.slice(2));
      if (num >= FEED_CONCURRENCY && !slowChannelDone) {
        startedPastFirstBatchWhileSlowActive = true;
      }
      await new Promise((r) => setTimeout(r, num === 0 ? 45 : 2));
      if (num === 0) slowChannelDone = true;
      inFlight -= 1;
      return {
        data: {
          items: [
            {
              contentDetails: { videoId: `v-${num}` },
              snippet: {
                title: `Video ${num}`,
                videoOwnerChannelId: `UC${num}`,
                videoOwnerChannelTitle: `Chan ${num}`,
                publishedAt: "2026-06-01T00:00:00Z",
              },
            },
          ],
        },
      };
    },
  );

  const client = new YouTubeClient(
    {} as never,
    {
      subscriptions: { list: subsMock },
      playlistItems: { list: uploadsMock },
    } as never,
  );

  const feed = await client.buildFeed(50, null);
  assert.strictEqual(feed.length, channelCount);
  assert.ok(maxInFlight <= FEED_CONCURRENCY, `maxInFlight=${maxInFlight}`);
  assert.ok(maxInFlight > 1, `expected concurrency > 1, got ${maxInFlight}`);
  assert.strictEqual(startedPastFirstBatchWhileSlowActive, true);
});

test("buildFeed skips per-channel errors but fails fast on QuotaError and AuthError", async (t) => {
  // Per-channel error is skipped
  const subsTwo = t.mock.fn(async () => makeSubPage(1, 2, undefined));
  const uploadsPartial = t.mock.fn(
    async ({ playlistId }: { playlistId: string }) => {
      if (playlistId === "UU1") {
        throw Object.assign(new Error("Request failed with status code 403"), {
          errors: [{ reason: "playlistItemsNotAccessible" }],
        });
      }
      return {
        data: {
          items: [
            {
              contentDetails: { videoId: "ok-vid" },
              snippet: {
                title: "OK",
                videoOwnerChannelId: "UC2",
                videoOwnerChannelTitle: "Channel 2",
                publishedAt: "2026-06-01T00:00:00Z",
              },
            },
          ],
        },
      };
    },
  );
  const partialClient = new YouTubeClient(
    {} as never,
    {
      subscriptions: { list: subsTwo },
      playlistItems: { list: uploadsPartial },
    } as never,
  );
  const partialFeed = await partialClient.buildFeed(10, null);
  assert.strictEqual(partialFeed.length, 1);
  assert.strictEqual(partialFeed[0]?.videoId, "ok-vid");

  // QuotaError aborts remaining channels and propagates
  const subsMany = t.mock.fn(async () => makeSubPage(1, 30, undefined));
  const uploadsQuota = t.mock.fn(async () => {
    await new Promise((r) => setTimeout(r, 2));
    throw Object.assign(new Error("Quota exceeded"), {
      errors: [{ reason: "quotaExceeded" }],
    });
  });
  const quotaClient = new YouTubeClient(
    {} as never,
    {
      subscriptions: { list: subsMany },
      playlistItems: { list: uploadsQuota },
    } as never,
  );
  await assert.rejects(() => quotaClient.buildFeed(10, null), QuotaError);
  assert.ok(
    uploadsQuota.mock.callCount() <= FEED_CONCURRENCY,
    `expected <= ${FEED_CONCURRENCY} calls, got ${uploadsQuota.mock.callCount()}`,
  );

  // AuthError aborts remaining channels and propagates
  const uploadsAuth = t.mock.fn(async () => {
    await new Promise((r) => setTimeout(r, 2));
    throw new Error("invalid_grant");
  });
  const authClient = new YouTubeClient(
    {} as never,
    {
      subscriptions: { list: subsMany },
      playlistItems: { list: uploadsAuth },
    } as never,
  );
  await assert.rejects(() => authClient.buildFeed(10, null), AuthError);
  assert.ok(
    uploadsAuth.mock.callCount() <= FEED_CONCURRENCY,
    `expected <= ${FEED_CONCURRENCY} calls, got ${uploadsAuth.mock.callCount()}`,
  );
});

// ---------------------------------------------------------------------------
// Medium & low impact optimizations (fields masks, cache sizing, singleflight)
// ---------------------------------------------------------------------------

test("YouTube API requests include partial-response fields masks", async (t) => {
  const subsMock = t.mock.fn(async () => makeSubPage(1, 2, undefined));
  const playlistMock = t.mock.fn(async () => ({ data: { items: [] } }));
  const videosMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          snippet: {
            title: "Vid",
            channelId: "UC1",
            channelTitle: "Chan",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
      ],
    },
  }));
  const client = new YouTubeClient(
    {} as never,
    {
      subscriptions: { list: subsMock },
      playlistItems: { list: playlistMock },
      videos: { list: videosMock },
    } as never,
  );

  await client.listSubscriptions(5);
  await client.listPlaylist("PL1", 5);
  await client.getVideoDetail("v1");

  const subArgs = (subsMock.mock.calls[0] as { arguments: unknown[] })
    .arguments[0] as Record<string, unknown>;
  const plArgs = (playlistMock.mock.calls[0] as { arguments: unknown[] })
    .arguments[0] as Record<string, unknown>;
  const vidArgs = (videosMock.mock.calls[0] as { arguments: unknown[] })
    .arguments[0] as Record<string, unknown>;

  assert.strictEqual(subArgs.fields, SUBSCRIPTIONS_FIELDS);
  assert.strictEqual(plArgs.fields, PLAYLIST_ITEMS_FIELDS);
  assert.strictEqual(vidArgs.fields, VIDEO_DETAIL_FIELDS);
});

test("listPlaylist avoids returning truncated cache after small-limit fetch when playlist has more items", async (t) => {
  const playlistMock = t.mock.fn(
    async ({ maxResults }: { maxResults: number }) => ({
      data: {
        items: Array.from({ length: maxResults }, (_, i) => ({
          contentDetails: { videoId: `v${i}` },
          snippet: {
            title: `Video ${i}`,
            videoOwnerChannelId: "UC1",
            videoOwnerChannelTitle: "Chan 1",
            publishedAt: "2026-06-01T00:00:00Z",
          },
        })),
        nextPageToken: "has-more",
      },
    }),
  );
  const client = new YouTubeClient(
    {} as never,
    { playlistItems: { list: playlistMock } } as never,
  );

  // Small forceRefresh fetch (e.g. list_channel_uploads with maxResults=3)
  const small = await client.listPlaylist("UU1", 3, true);
  assert.strictEqual(small.length, 3);
  assert.strictEqual(playlistMock.mock.callCount(), 1);

  // Larger cached fetch (e.g. buildFeed requesting 15) must re-fetch 15 instead of returning 3
  const larger = await client.listPlaylist("UU1", 15, false);
  assert.strictEqual(larger.length, 15);
  assert.strictEqual(playlistMock.mock.callCount(), 2);

  // Exhausted playlist (no nextPageToken) serves larger maxResults from cache without re-fetching
  const shortMock = t.mock.fn(async () => ({
    data: {
      items: [
        {
          contentDetails: { videoId: "only1" },
          snippet: {
            title: "Only 1",
            videoOwnerChannelId: "UC2",
            videoOwnerChannelTitle: "Chan 2",
            publishedAt: "2026-06-01T00:00:00Z",
          },
        },
      ],
      nextPageToken: undefined,
    },
  }));
  const shortClient = new YouTubeClient(
    {} as never,
    { playlistItems: { list: shortMock } } as never,
  );
  await shortClient.listPlaylist("UU2", 3, true);
  const allFromShort = await shortClient.listPlaylist("UU2", 15, false);
  assert.strictEqual(allFromShort.length, 1);
  assert.strictEqual(shortMock.mock.callCount(), 1);
});

test("listPlaylist and getVideoDetail deduplicate concurrent cold-cache requests", async (t) => {
  const playlistMock = t.mock.fn(async () => {
    await new Promise((r) => setTimeout(r, 15));
    return {
      data: {
        items: Array.from({ length: 10 }, (_, i) => ({
          contentDetails: { videoId: `pv${i}` },
          snippet: {
            title: `PV ${i}`,
            videoOwnerChannelId: "UC1",
            videoOwnerChannelTitle: "Chan",
            publishedAt: "2026-06-01T00:00:00Z",
          },
        })),
      },
    };
  });
  const videosMock = t.mock.fn(async () => {
    await new Promise((r) => setTimeout(r, 15));
    return {
      data: {
        items: [
          {
            snippet: {
              title: "Singleflight Video",
              channelId: "UC1",
              channelTitle: "Chan",
              publishedAt: "2026-06-01T00:00:00Z",
            },
          },
        ],
      },
    };
  });
  const client = new YouTubeClient(
    {} as never,
    {
      playlistItems: { list: playlistMock },
      videos: { list: videosMock },
    } as never,
  );

  const [pl10, pl4] = await Promise.all([
    client.listPlaylist("PL_SF", 10),
    client.listPlaylist("PL_SF", 4),
  ]);
  assert.strictEqual(pl10.length, 10);
  assert.strictEqual(pl4.length, 4);
  assert.strictEqual(playlistMock.mock.callCount(), 1);

  const [vA, vB] = await Promise.all([
    client.getVideoDetail("vid_sf"),
    client.getVideoDetail("vid_sf"),
  ]);
  assert.strictEqual(vA.title, "Singleflight Video");
  assert.strictEqual(vB.title, "Singleflight Video");
  assert.strictEqual(videosMock.mock.callCount(), 1);
});

test("videoCache refreshes recency on read (LRU eviction)", async (t) => {
  const videosMock = t.mock.fn(async ({ id }: { id: string[] }) => ({
    data: {
      items: [
        {
          snippet: {
            title: `Video ${id[0]}`,
            channelId: "UC1",
            channelTitle: "Chan",
            publishedAt: "2026-01-01T00:00:00Z",
          },
        },
      ],
    },
  }));
  const client = new YouTubeClient(
    {} as never,
    { videos: { list: videosMock } } as never,
  );

  for (let i = 0; i < MAX_CACHE_ENTRIES; i += 1) {
    await client.getVideoDetail(`vid_${i}`);
  }
  // Touch vid_0 so vid_1 becomes least-recently used
  await client.getVideoDetail("vid_0");
  // Insert one new item to trigger eviction
  await client.getVideoDetail(`vid_${MAX_CACHE_ENTRIES}`);

  const callsBefore = videosMock.mock.callCount();
  await client.getVideoDetail("vid_0");
  assert.strictEqual(videosMock.mock.callCount(), callsBefore);
  await client.getVideoDetail("vid_1");
  assert.strictEqual(videosMock.mock.callCount(), callsBefore + 1);
});

test("buildFeed keeps newest duplicate timestamp and sorts undated items last", async (t) => {
  const subsMock = t.mock.fn(async () => makeSubPage(1, 2, undefined));
  const uploadsMock = t.mock.fn(
    async ({ playlistId }: { playlistId: string }) => {
      if (playlistId === "UU1") {
        return {
          data: {
            items: [
              {
                contentDetails: { videoId: "dup" },
                snippet: {
                  title: "Dup Older",
                  videoOwnerChannelId: "UC1",
                  videoOwnerChannelTitle: "Chan 1",
                  publishedAt: "2026-01-01T00:00:00Z",
                },
              },
              {
                contentDetails: { videoId: "undated" },
                snippet: {
                  title: "Undated",
                  videoOwnerChannelId: "UC1",
                  videoOwnerChannelTitle: "Chan 1",
                  publishedAt: "",
                },
              },
            ],
          },
        };
      }
      return {
        data: {
          items: [
            {
              contentDetails: { videoId: "dup" },
              snippet: {
                title: "Dup Newer",
                videoOwnerChannelId: "UC2",
                videoOwnerChannelTitle: "Chan 2",
                publishedAt: "2026-06-01T00:00:00Z",
              },
            },
          ],
        },
      };
    },
  );
  const client = new YouTubeClient(
    {} as never,
    {
      subscriptions: { list: subsMock },
      playlistItems: { list: uploadsMock },
    } as never,
  );

  const feed = await client.buildFeed(10, null);
  assert.deepStrictEqual(
    feed.map((v) => v.title),
    ["Dup Newer", "Undated"],
  );
});

// ---------------------------------------------------------------------------
// Regression tests (401/403 mapping, loadEnv retry, pagination dedupe, races)
// ---------------------------------------------------------------------------

test("mapError throws AuthError for structured HTTP 401 without 401 in message and buildFeed aborts", async (t) => {
  const gaxios401 = Object.assign(
    new Error("Request had invalid authentication credentials."),
    {
      status: 401,
      response: {
        status: 401,
        data: {
          error: {
            code: 401,
            errors: [{ reason: "authError" }],
          },
        },
      },
    },
  );
  assert.throws(() => YouTubeClient.mapError(gaxios401), AuthError);

  const subsMany = t.mock.fn(async () => makeSubPage(1, 25, undefined));
  const uploads401 = t.mock.fn(async () => {
    await new Promise((r) => setTimeout(r, 2));
    throw gaxios401;
  });
  const client = new YouTubeClient(
    {} as never,
    {
      subscriptions: { list: subsMany },
      playlistItems: { list: uploads401 },
    } as never,
  );
  await assert.rejects(() => client.buildFeed(10, null), AuthError);
  assert.ok(
    uploads401.mock.callCount() <= FEED_CONCURRENCY,
    `expected <= ${FEED_CONCURRENCY} calls, got ${uploads401.mock.callCount()}`,
  );
});

test("mapError does not turn unlisted structured 403 reason into QuotaError and buildFeed skips that channel", async (t) => {
  const unlisted403 = Object.assign(new Error("Forbidden (403) for playlist"), {
    status: 403,
    response: {
      status: 403,
      data: {
        error: {
          code: 403,
          errors: [{ reason: "playlistOperationUnsupported" }],
        },
      },
    },
  });
  assert.throws(
    () => YouTubeClient.mapError(unlisted403),
    (err: Error) =>
      !(err instanceof QuotaError) &&
      err.message.includes("playlistOperationUnsupported"),
  );

  const subsTwo = t.mock.fn(async () => makeSubPage(1, 2, undefined));
  const uploadsMock = t.mock.fn(
    async ({ playlistId }: { playlistId: string }) => {
      if (playlistId === "UU1") throw unlisted403;
      return {
        data: {
          items: [
            {
              contentDetails: { videoId: "vid-ok" },
              snippet: {
                title: "Channel 2 Video",
                videoOwnerChannelId: "UC2",
                videoOwnerChannelTitle: "Channel 2",
                publishedAt: "2026-06-01T00:00:00Z",
              },
            },
          ],
        },
      };
    },
  );
  const client = new YouTubeClient(
    {} as never,
    {
      subscriptions: { list: subsTwo },
      playlistItems: { list: uploadsMock },
    } as never,
  );
  const feed = await client.buildFeed(10, null);
  assert.strictEqual(feed.length, 1);
  assert.strictEqual(feed[0]?.videoId, "vid-ok");
});

test("loadEnv retries when credentials were missing on first call and loads newly created .env", () => {
  const origClientId = process.env.CLIENT_ID;
  const origClientSecret = process.env.CLIENT_SECRET;
  const root = mkdtempSync(join(tmpdir(), "yt-personal-feed-env-"));
  try {
    delete process.env.CLIENT_ID;
    delete process.env.CLIENT_SECRET;
    const envFile = join(root, ".env");

    // First call before .env exists leaves credentials unset and must not permanently latch
    loadEnv([envFile]);
    assert.strictEqual(process.env.CLIENT_ID, undefined);
    assert.strictEqual(process.env.CLIENT_SECRET, undefined);

    // Creating .env afterwards is picked up on the next loadEnv() call
    writeFileSync(envFile, "CLIENT_ID=late-id\nCLIENT_SECRET=late-secret\n");
    loadEnv([envFile]);
    assert.strictEqual(process.env.CLIENT_ID, "late-id");
    assert.strictEqual(process.env.CLIENT_SECRET, "late-secret");

    // Once both credentials exist, loadEnv() skips reloading overwritten file
    writeFileSync(envFile, "CLIENT_ID=other-id\nCLIENT_SECRET=other-secret\n");
    loadEnv([envFile]);
    assert.strictEqual(process.env.CLIENT_ID, "late-id");
    assert.strictEqual(process.env.CLIENT_SECRET, "late-secret");
  } finally {
    if (origClientId === undefined) delete process.env.CLIENT_ID;
    else process.env.CLIENT_ID = origClientId;
    if (origClientSecret === undefined) delete process.env.CLIENT_SECRET;
    else process.env.CLIENT_SECRET = origClientSecret;
    rmSync(root, { recursive: true, force: true });
  }
});

test("listSubscriptions deduplicates overlapping channels when resuming pagination", async (t) => {
  const listMock = t.mock.fn(async ({ pageToken }: { pageToken?: string }) => {
    if (!pageToken) {
      // Channels UC1..UC3
      return makeSubPage(1, 3, "page-2");
    }
    // Page 2 shifts and repeats UC3 before UC4..UC5
    return makeSubPage(3, 3, undefined);
  });
  const client = new YouTubeClient(
    {} as never,
    { subscriptions: { list: listMock } } as never,
  );

  const page1 = await client.listSubscriptions(3);
  assert.deepStrictEqual(
    page1.map((s) => s.channelId),
    ["UC1", "UC2", "UC3"],
  );

  const all = await client.listSubscriptions(5);
  assert.deepStrictEqual(
    all.map((s) => s.channelId),
    ["UC1", "UC2", "UC3", "UC4", "UC5"],
  );
  assert.strictEqual(listMock.mock.callCount(), 2);
});

test("listPlaylist smaller forceRefresh does not clobber larger in-flight request and buildFeed handles multiple undated items", async (t) => {
  const playlistMock = t.mock.fn(
    async ({ maxResults }: { maxResults: number }) => {
      await new Promise((r) => setTimeout(r, maxResults === 15 ? 25 : 10));
      return {
        data: {
          items: Array.from({ length: maxResults }, (_, i) => ({
            contentDetails: { videoId: `v-${i}` },
            snippet: {
              title: `Video ${i}`,
              videoOwnerChannelId: "UC1",
              videoOwnerChannelTitle: "Chan",
              publishedAt: "",
            },
          })),
          nextPageToken: "more",
        },
      };
    },
  );
  const client = new YouTubeClient(
    {} as never,
    { playlistItems: { list: playlistMock } } as never,
  );

  const p15 = client.listPlaylist("PL_RACE", 15, false);
  const p3Refresh = client.listPlaylist("PL_RACE", 3, true);
  // Arrives while both p15 and p3Refresh are in flight; should share p15, not fire a 3rd request
  const p12 = client.listPlaylist("PL_RACE", 12, false);

  const [r15, r3, r12] = await Promise.all([p15, p3Refresh, p12]);
  assert.strictEqual(r15.length, 15);
  assert.strictEqual(r3.length, 3);
  assert.strictEqual(r12.length, 12);
  assert.strictEqual(playlistMock.mock.callCount(), 2);

  // Multiple undated items sort deterministically without NaN comparator results
  const feed = await client.buildFeed(5, null, "UC1");
  assert.strictEqual(feed.length, 5);
});
