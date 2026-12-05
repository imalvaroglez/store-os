import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { cdmxDay, cdmxDayRange, runReleaseWindowWatchdog } from "./releaseWindowWatchdog";
import handler from "../../api/release-window-watchdog";
import { decideAutomaticPages, decideAutomaticRun, utcRangeForLocalDay } from "../../scripts/release-window-run-guard.mjs";

const NOW = new Date("2026-12-05T12:00:00.000Z"); // 06:00 CDMX
const run = (overrides: Record<string, unknown> = {}) => ({
  created_at: "2026-12-05T11:20:00.000Z",
  display_title: "release-window / watchdog",
  event: "workflow_dispatch",
  status: "completed",
  ...overrides,
});

function mockFetch(options: {
  pages?: Array<unknown[]>;
  active?: Record<string, unknown[]>;
  dispatchStatus?: number;
  failStatus?: number;
}) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (options.failStatus) return new Response("forbidden", { status: options.failStatus });
    if (url.pathname.endsWith("/dispatches")) return new Response(null, { status: options.dispatchStatus ?? 204 });
    const status = url.searchParams.get("status");
    if (status) {
      return new Response(JSON.stringify({ workflow_runs: options.active?.[status] ?? [] }), { status: 200 });
    }
    const page = Number(url.searchParams.get("page") ?? "1");
    const runs = options.pages?.[page - 1] ?? [];
    const total = options.pages?.reduce((sum, values) => sum + values.length, 0) ?? 0;
    return new Response(JSON.stringify({ total_count: total, workflow_runs: runs }), { status: 200 });
  });
}

describe("release window watchdog", () => {
  it("interprets the run day in Mexico City across UTC midnight", () => {
    expect(cdmxDay(new Date("2026-12-05T05:59:00.000Z"))).toBe("2026-12-04");
    expect(cdmxDay(new Date("2026-12-05T06:00:00.000Z"))).toBe("2026-12-05");
    const range = "2026-12-05T06:00:00.000Z..2026-12-06T06:00:00.000Z";
    expect(cdmxDayRange(NOW)).toBe(range);
    expect(utcRangeForLocalDay("2026-12-05")).toBe(range);
  });

  it("dispatches only the existing release-window workflow on main when no run exists today", async () => {
    const fetchImpl = mockFetch({ pages: [[run({ created_at: "2026-12-04T23:59:00.000Z" })]] });

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .resolves.toEqual({ outcome: "dispatched" });

    const dispatchCall = fetchImpl.mock.calls.find(([input]) => String(input).endsWith("/release-window.yml/dispatches"));
    expect(dispatchCall).toBeDefined();
    const [dispatchUrl, dispatchOptions] = dispatchCall!;
    expect(String(dispatchUrl)).toContain("/release-window.yml/dispatches");
    expect(dispatchOptions).toMatchObject({
      method: "POST",
      body: JSON.stringify({ ref: "main", inputs: { watchdog: "true", dry_run: "false" } }),
    });
    const dailyQuery = fetchImpl.mock.calls.map(([input]) => new URL(String(input)))
      .find((url) => url.searchParams.has("created"));
    expect(dailyQuery?.searchParams.get("created")).toBe("2026-12-05T06:00:00.000Z..2026-12-06T06:00:00.000Z");
  });

  it("does not retry a failed release attempt from today", async () => {
    const fetchImpl = mockFetch({ pages: [[run({ status: "completed", conclusion: "failure" })]] });

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .resolves.toEqual({ outcome: "already-attempted", runStatus: "completed" });
    expect(fetchImpl.mock.calls.some(([input]) => String(input).endsWith("/dispatches"))).toBe(false);
  });

  it("does not dispatch while any release window is active", async () => {
    const fetchImpl = mockFetch({ active: { in_progress: [run({ created_at: "2026-12-04T22:00:00.000Z", status: "in_progress" })] } });

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .resolves.toEqual({ outcome: "already-running", runStatus: "in_progress" });
    expect(fetchImpl.mock.calls.some(([input]) => new URL(String(input)).searchParams.has("created"))).toBe(false);
  });

  it("ignores a same-day dry run and dispatches a real window", async () => {
    const fetchImpl = mockFetch({ pages: [[run({ display_title: "release-window / dry-run" })]] });

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .resolves.toEqual({ outcome: "dispatched" });
    expect(fetchImpl.mock.calls.some(([input]) => String(input).endsWith("/dispatches"))).toBe(true);
  });

  it("paginates past more than 100 dry runs before deciding whether a release was attempted", async () => {
    const dryRuns = Array.from({ length: 100 }, (_, index) => run({
      databaseId: index + 1,
      display_title: "release-window / dry-run",
    }));
    const actualRun = run({ display_title: "release-window / watchdog", status: "completed" });
    const fetchImpl = mockFetch({ pages: [dryRuns, [actualRun]] });

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .resolves.toEqual({ outcome: "already-attempted", runStatus: "completed" });
    const queriedPages = fetchImpl.mock.calls.map(([input]) => new URL(String(input)))
      .filter((url) => url.searchParams.has("created"))
      .map((url) => url.searchParams.get("page"));
    expect(queriedPages).toEqual(["1", "2"]);
    expect(fetchImpl.mock.calls.some(([input]) => String(input).endsWith("/dispatches"))).toBe(false);
  });

  it("fails closed when the current-day search reaches GitHub's 1,000-run cap", async () => {
    const runs = Array.from({ length: 100 }, (_, index) => run({
      databaseId: index + 1,
      display_title: "release-window / dry-run",
    }));
    const fetchImpl = mockFetch({ pages: Array.from({ length: 10 }, () => runs) });

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .rejects.toThrow("github_runs_pagination_limit");
    expect(fetchImpl.mock.calls.some(([input]) => String(input).endsWith("/dispatches"))).toBe(false);
  });

  it("fails closed if the release-window history cannot be read", async () => {
    const fetchImpl = mockFetch({ failStatus: 403 });

    await expect(runReleaseWindowWatchdog({ token: "test-token", now: NOW, fetchImpl }))
      .rejects.toThrow("github_runs_http_403");
    expect(fetchImpl.mock.calls.some(([input]) => String(input).endsWith("/dispatches"))).toBe(false);
  });

  it("fails closed if the workflow dispatch is rejected", async () => {
    const fetchImpl = mockFetch({ pages: [[]], dispatchStatus: 403 });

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

  it("checks every page before electing one same-day automatic run", () => {
    const current = { databaseId: 200, createdAt: "2026-12-05T09:00:00.000Z", displayTitle: "release-window / watchdog" };
    const prior = { databaseId: 99, createdAt: "2026-12-05T08:00:00.000Z", displayTitle: "release-window / manual" };
    const dryRuns = Array.from({ length: 100 }, (_, index) => ({
      databaseId: index + 300,
      createdAt: "2026-12-05T08:30:00.000Z",
      displayTitle: "release-window / dry-run",
    }));

    expect(decideAutomaticPages({
      pages: [
        { total_count: 102, workflow_runs: [current, ...dryRuns.slice(0, 99)] },
        { total_count: 102, workflow_runs: [dryRuns[99], prior] },
      ],
      currentRunId: current.databaseId,
      today: "2026-12-05",
    })).toEqual({ outcome: "duplicate", runId: prior.databaseId });
  });

  it("fails closed at GitHub's 1,000-result search cap", () => {
    expect(decideAutomaticPages({
      pages: [{ total_count: 1000, workflow_runs: [] }],
      currentRunId: 200,
      today: "2026-12-05",
    })).toEqual({ outcome: "invalid" });
  });
});
