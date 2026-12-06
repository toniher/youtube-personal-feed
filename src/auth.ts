#!/usr/bin/env node

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { platform } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Auth, google } from "googleapis";
import { loadEnv, YOUTUBE_SCOPE } from "./config.js";
import { persistTokens } from "./youtube.js";

const PLAIN_HEADERS = {
  "content-type": "text/plain; charset=utf-8",
  "x-content-type-options": "nosniff",
};

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "x-content-type-options": "nosniff",
};

export function buildBrowserCommand(
  url: string,
  targetPlatform: NodeJS.Platform = platform(),
): [string, string[]] {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing to open non-HTTPS URL: ${parsed.protocol}`);
  }
  const safeUrl = parsed.href;
  if (targetPlatform === "darwin") return ["open", [safeUrl]];
  if (targetPlatform === "win32") {
    return ["rundll32", ["url.dll,FileProtocolHandler", safeUrl]];
  }
  return ["xdg-open", [safeUrl]];
}

export function isValidOAuthState(
  received: string | null,
  expected: string,
): boolean {
  if (!received || !expected) return false;
  const receivedBuf = Buffer.from(received, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (receivedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(receivedBuf, expectedBuf);
}

async function openBrowser(url: string): Promise<void> {
  try {
    const [bin, args] = buildBrowserCommand(url);
    const child = spawn(bin, args, {
      stdio: "ignore",
      detached: true,
      shell: false,
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Browser opening is best-effort; the URL is printed to the terminal.
  }
}

async function main(): Promise<void> {
  loadEnv();
  if (!process.env.CLIENT_ID || !process.env.CLIENT_SECRET) {
    throw new Error(
      "Missing Google OAuth credentials. 1. Create a Desktop OAuth client in Google Cloud Console (see README.md). 2. Set CLIENT_ID and CLIENT_SECRET in the environment, .env, or ~/.config/youtube-personal-mcp/.env.",
    );
  }

  let redirectUri = "";
  let oauth: InstanceType<typeof google.auth.OAuth2> | null = null;
  let expectedState = "";
  let codeVerifier = "";
  let exchanging = false;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", redirectUri || "http://127.0.0.1");
    if (url.pathname !== "/") {
      res.writeHead(404, PLAIN_HEADERS).end("Not found");
      return;
    }
    if (!oauth || !expectedState || !codeVerifier) {
      res.writeHead(503, PLAIN_HEADERS).end("Authorization server starting");
      return;
    }
    if (!isValidOAuthState(url.searchParams.get("state"), expectedState)) {
      res
        .writeHead(400, PLAIN_HEADERS)
        .end("Invalid OAuth state.\nClose this window and retry.");
      return;
    }
    const error = url.searchParams.get("error");
    if (error) {
      res
        .writeHead(400, PLAIN_HEADERS)
        .end(`Authorization failed: ${error}\nClose this window and retry.`);
      console.error(`Authorization failed: ${error}`);
      server.close();
      clearTimeout(timeout);
      process.exitCode = 1;
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      res.writeHead(400, PLAIN_HEADERS).end("Missing authorization code");
      return;
    }
    if (exchanging) {
      res
        .writeHead(409, PLAIN_HEADERS)
        .end("Authorization already in progress");
      return;
    }
    exchanging = true;
    const activeOAuth = oauth;
    const activeCodeVerifier = codeVerifier;
    void (async () => {
      try {
        const { tokens } = await activeOAuth.getToken({
          code,
          codeVerifier: activeCodeVerifier,
        });
        persistTokens(tokens as unknown as Record<string, unknown>);
        res.writeHead(200, HTML_HEADERS);
        res.end(
          "<h3>Authorization complete</h3><p>You can close this window and return to your terminal.</p>",
        );
        server.close();
        clearTimeout(timeout);
        console.log("\nAuthorization complete. Tokens saved.");
        process.exit(0);
      } catch (err) {
        res
          .writeHead(500, PLAIN_HEADERS)
          .end("Failed to exchange authorization code");
        console.error(
          "Token exchange failed:",
          err instanceof Error ? err.message : String(err),
        );
        server.close();
        clearTimeout(timeout);
        process.exit(1);
      }
    })();
  });

  const timeout = setTimeout(
    () => {
      console.error("Timed out waiting for authorization (5 minutes).");
      server.close();
      process.exit(1);
    },
    5 * 60 * 1000,
  );

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address !== "object") {
        reject(new Error("Could not bind a loopback port"));
        return;
      }
      resolve(address.port);
    });
  });

  redirectUri = `http://127.0.0.1:${port}`;
  oauth = new google.auth.OAuth2({
    clientId: process.env.CLIENT_ID,
    clientSecret: process.env.CLIENT_SECRET,
    redirectUri,
  });
  expectedState = randomBytes(16).toString("hex");
  const pkce = await oauth.generateCodeVerifierAsync();
  if (!pkce.codeChallenge) {
    throw new Error("Failed to generate PKCE code challenge");
  }
  codeVerifier = pkce.codeVerifier;

  const authUrl = oauth.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [YOUTUBE_SCOPE],
    state: expectedState,
    code_challenge: pkce.codeChallenge,
    code_challenge_method: Auth.CodeChallengeMethod.S256,
  });
  console.log(
    "\nOpen this URL in your browser and sign in with your YouTube account:\n",
  );
  console.log(`  ${authUrl}\n`);
  void openBrowser(authUrl);
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
