import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { cdmxDay, runReleaseWindowWatchdog } from "./releaseWindowWatchdog";
import handler from "../../api/release-window-watchdog";
import { decideAutomaticRun } from "../../scripts/release-window-run-guard.mjs";

const NOW = new Date("2026-12-05T12:00:00.000Z"); // 06:00 CDMX
const run = (overrides: Record<string, unknown> = {}) => ({
  created_at: "2026-12-05T11:20:00.000Z",
  display_title: "release-window / watchdog",
  event: "workflow_dispatch",
  status: "completed",
  ...overrides,
});

function mockFetch(runs: unknown, dispatchStatus = 204) {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 }))
    .mockResolvedValueOnce(new Response(null, { status: dispatchStatus }));
  return fetchImpl;
}

describe("release window watchdog", () => {
  it("interprets the run day in Mexico City across UTC midnight", () => {
    expect(cdmxDay(new Date("2026-12-05T05:59:00.000Z"))).toBe("2026-12-04");
    expect(cdmxDay(new Date("2026-12-05T06:00:00.000Z"))).toBe("2026-12-05");
  });

  it("dispatches only the existing release-window workflow on main when no run exists today", async () => {
    const fetchImpl = mockFetch([run({ created_at: "2026-12-04T23:59:00.000Z" })]);

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .resolves.toEqual({ outcome: "dispatched" });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][0]).toContain("/release-window.yml/dispatches");
    expect(fetchImpl.mock.calls[1][1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ ref: "main", inputs: { watchdog: "true", dry_run: "false" } }),
    });
  });

  it("does not retry a failed release attempt from today", async () => {
    const fetchImpl = mockFetch([run({ status: "completed", conclusion: "failure" })]);

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .resolves.toEqual({ outcome: "already-attempted", runStatus: "completed" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not dispatch while any release window is active", async () => {
    const fetchImpl = mockFetch([run({ created_at: "2026-12-04T22:00:00.000Z", status: "in_progress" })]);

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .resolves.toEqual({ outcome: "already-running", runStatus: "in_progress" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("ignores a same-day dry run and dispatches a real window", async () => {
    const fetchImpl = mockFetch([run({ display_title: "release-window / dry-run" })]);

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .resolves.toEqual({ outcome: "dispatched" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("fails closed if the release-window history cannot be read", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("forbidden", { status: 403 })
    );

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .rejects.toThrow("github_runs_http_403");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("fails closed if the workflow dispatch is rejected", async () => {
    const fetchImpl = mockFetch([], 403);

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .rejects.toThrow("github_dispatch_http_403");
  });

  it("schedules two free daily recovery checks ahead of the existing release window", () => {
    const config = JSON.parse(readFileSync(new URL("../../vercel.json", import.meta.url), "utf8"));
    expect(config.crons).toEqual([
      { path: "/api/release-window-watchdog", schedule: "0 9 * * *" },
      { path: "/api/release-window-watchdog", schedule: "0 10 * * *" },
    ]);
  });

  it("rejects unauthenticated requests before reading or dispatching GitHub workflows", async () => {
    const oldCron = process.env.CRON_SECRET;
    const oldToken = process.env.GITHUB_RELEASE_TOKEN;
    process.env.CRON_SECRET = "cron-secret";
    process.env.GITHUB_RELEASE_TOKEN = "github-token";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const response = {
      headers: {} as Record<string, string>,
      setHeader(name: string, value: string) { this.headers[name] = value; },
      status(code: number) { this.statusCode = code; return this; },
      json(body: unknown) { this.body = body; return this; },
      statusCode: 0,
      body: undefined as unknown,
    };

    try {
      await handler({ method: "GET", headers: {} }, response);
      expect(response.statusCode).toBe(401);
      expect(response.body).toEqual({ error: "unauthorized" });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      if (oldCron === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = oldCron;
      if (oldToken === undefined) delete process.env.GITHUB_RELEASE_TOKEN;
      else process.env.GITHUB_RELEASE_TOKEN = oldToken;
    }
  });

  it("elects the oldest same-day run so simultaneous watchdog dispatches cannot both skip", () => {
    const first = { databaseId: 100, createdAt: "2026-12-05T09:00:00.000Z", displayTitle: "release-window / watchdog" };
    const second = { databaseId: 101, createdAt: "2026-12-05T09:00:01.000Z", displayTitle: "release-window / watchdog" };

    expect(decideAutomaticRun({ runs: [first, second], currentRunId: 100, today: "2026-12-05" }))
      .toEqual({ outcome: "proceed" });
    expect(decideAutomaticRun({ runs: [first, second], currentRunId: 101, today: "2026-12-05" }))
      .toEqual({ outcome: "duplicate", runId: 100 });
  });

  it("fails closed when GitHub has not indexed the current automatic run", () => {
    expect(decideAutomaticRun({
      runs: [{ databaseId: 100, createdAt: "2026-12-05T09:00:00.000Z", displayTitle: "release-window / watchdog" }],
      currentRunId: 999,
      today: "2026-12-05",
    }))
      .toEqual({ outcome: "invalid" });
  });
});
