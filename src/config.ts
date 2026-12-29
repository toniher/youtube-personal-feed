import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "node:process";

export const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.readonly";

export const PROJECT_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
);

export function loadEnv(envPaths?: string[]): void {
  if (process.env.CLIENT_ID && process.env.CLIENT_SECRET) return;
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const paths = envPaths ?? [
    join(PROJECT_ROOT, ".env"),
    join(configDir, "youtube-personal-mcp", ".env"),
  ];
  for (const envPath of paths) {
    try {
      loadEnvFile(envPath);
    } catch {}
  }
}

export function tokenFilePath(): string {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "youtube-personal-mcp", "token.json");
}
