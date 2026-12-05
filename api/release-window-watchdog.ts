import { timingSafeEqual } from "node:crypto";
import { runReleaseWindowWatchdog } from "../src/lib/releaseWindowWatchdog.ts";

type WatchdogRequest = {
  method?: string;
  headers?: { authorization?: string; Authorization?: string };
};

type WatchdogResponse = {
  setHeader(name: string, value: string): void;
  status(code: number): WatchdogResponse;
  json(body: unknown): WatchdogResponse;
};

function bearerToken(request: WatchdogRequest) {
  const value = request.headers?.authorization ?? request.headers?.Authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(value);
  return match?.[1] ?? "";
}

function authorized(request: WatchdogRequest, secret: string) {
  const provided = Buffer.from(bearerToken(request));
  const expected = Buffer.from(secret);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export default async function handler(request: WatchdogRequest, response: WatchdogResponse) {
  response.setHeader("Cache-Control", "no-store");

  if (request.method !== "GET") {
    return response.status(405).json({ error: "method_not_allowed" });
  }

  const cronSecret = process.env.CRON_SECRET;
  const githubToken = process.env.GITHUB_RELEASE_TOKEN;
  if (!cronSecret || !githubToken) {
    return response.status(503).json({ error: "watchdog_not_configured" });
  }
  if (!authorized(request, cronSecret)) {
    return response.status(401).json({ error: "unauthorized" });
  }

  try {
    const result = await runReleaseWindowWatchdog({ token: githubToken });
    return response.status(200).json(result);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown_error";
    console.error("release_window_watchdog_failed", reason);
    return response.status(502).json({ error: "github_request_failed" });
  }
}
