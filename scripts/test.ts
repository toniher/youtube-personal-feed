import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert";
import { buildBrowserCommand, isValidOAuthState } from "../src/auth.js";
import {
  queryInputSchema,
  youtubeIdInputSchema,
  type FeedVideo,
} from "../src/types.js";
import {
  dedupeByVideoId,
  MAX_CACHE_ENTRIES,
  MAX_SUBSCRIPTION_PAGES,
  persistTokens,
  uploadsPlaylistId,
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
  } as unknown as ReturnType<typeof import("googleapis").google.youtube>;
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
  } as unknown as ReturnType<typeof import("googleapis").google.youtube>;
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
  } as unknown as ReturnType<typeof import("googleapis").google.youtube>;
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
  } as unknown as ReturnType<typeof import("googleapis").google.youtube>;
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
  } as unknown as ReturnType<typeof import("googleapis").google.youtube>;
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
  } as unknown as ReturnType<typeof import("googleapis").google.youtube>;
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
  } as unknown as ReturnType<typeof import("googleapis").google.youtube>;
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
  } as unknown as ReturnType<typeof import("googleapis").google.youtube>;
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
