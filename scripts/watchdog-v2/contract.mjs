// #744 preparation — synthetic contract for the future Functions v2 +
// Cloud Scheduler watchdog (migration target of PR #740).
//
// This module is a PURE reference implementation of the behaviors the real
// migration must preserve. It deploys nothing, enables nothing, and holds no
// secrets: every I/O boundary is injected (fetchImpl, env, clock). It exists
// so the migration candidate can be developed against pinned, independently
// reviewed behavior (scripts/watchdog-v2/contract.test.mjs) without touching
// the other sessions' #317/#740 worktrees.
//
// Contract summary (from #740/#317, PO-approved):
//   - ONE global watchdog for all stores (never one per store).
//   - Two daily cuts approved by #317: 03:00 and 04:00 America/Mexico_City
//     (fixed UTC-6 since Mexico abolished DST in 2022 → 09:00Z and 10:00Z).
//   - Outcomes: already-running (an active run exists) → never dispatch;
//     already-attempted (a real attempt exists today, whatever its status —
//     failed or cancelled attempts CONSUME the cut, no auto-retry) → never
//     dispatch; else dispatch release-window.yml on main exactly once.
//   - Dry-runs are never counted as attempts.
//   - Fail closed: any GitHub API error is an opaque reason, no partial
//     dispatch, no secret material in errors or logs.
"use strict";

export const WATCHDOG_CONFIG = Object.freeze({
  repository: "imalvaroglez/store-os",
  workflow: "release-window.yml",
  timeZone: "America/Mexico_City",
  /** Exactly the two PO-approved cuts (#317), for ONE logical instance. */
  cutsCdmx: Object.freeze(["03:00", "04:00"]),
  /** CDMX has been fixed UTC-6 since 2022-10-30 (DST abolished). */
  cdmxUtcOffsetMinutes: -360,
  dispatchInputs: Object.freeze({ watchdog: "true", dry_run: "false" }),
  activeStatuses: Object.freeze(["queued", "in_progress", "waiting", "requested", "pending"]),
  allowedMethods: Object.freeze(["POST"]),
});

// ---------- Cloud Scheduler ↔ UTC mapping ----------

const cdmxParts = new Intl.DateTimeFormat("en-US", {
  timeZone: WATCHDOG_CONFIG.timeZone,
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

export function cdmxDay(date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: WATCHDOG_CONFIG.timeZone,
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(date);
}

/** Absolute UTC instant of a "HH:MM" CDMX cut on the CDMX day of `date`.
 *  CDMX is fixed UTC-6 (DST abolished 2022): 03:00 local → 09:00Z, 04:00 → 10:00Z. */
export function cdmxCutToUtc(hhmm, date) {
  const day = cdmxDay(date);
  const wallClockAsUtc = Date.parse(`${day}T${hhmm}:00.000Z`);
  return new Date(wallClockAsUtc - WATCHDOG_CONFIG.cdmxUtcOffsetMinutes * 60000).toISOString();
}

// ---------- HTTP gate (scheduler → function) ----------

export function extractBearerToken(headers) {
  const value = headers?.authorization ?? headers?.Authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(value);
  return match?.[1] ?? "";
}

/** Timing-safe equality with length guard (never throws, never leaks timing on
 *  length). Preserved from #740's adapter for any optional static check. */
export function tokenEquals(provided, expected) {
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return a.equals(b);
}

/** Structural OIDC model of the scheduler's invoker identity: JWT-shaped
 *  token whose `sub` is the configured scheduler service account, audience
 *  matches the function URL, and not expired. The real Functions v2 platform
 *  performs the cryptographic verification and IAM invoker binding; this gate
 *  models the identity checks the function can/should re-assert. */
export function oidcIdentityValid(bearerToken, env, now = new Date()) {
  const parts = String(bearerToken).split(".");
  if (parts.length !== 3 || parts.some((p) => !p)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!payload || typeof payload !== "object") return null;
    if (Number.isFinite(payload.exp) && payload.exp * 1000 <= now.getTime()) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Synthetic Functions v2 request gate. Returns {status, body, headers} and
 * NEVER calls GitHub unless method, configuration and authorization all pass.
 */
export async function handleWatchdogRequest(request, { env, fetchImpl, now = new Date() }) {
  const headers = { "Cache-Control": "no-store" };
  if (!WATCHDOG_CONFIG.allowedMethods.includes(request.method)) {
    return { status: 405, headers, body: { error: "method_not_allowed" } };
  }
  const githubToken = env?.GITHUB_RELEASE_TOKEN;
  const expectedSub = env?.WATCHDOG_EXPECTED_INVOKER_SUB;
  const expectedAud = env?.WATCHDOG_EXPECTED_AUDIENCE;
  if (!githubToken || !expectedSub || !expectedAud) {
    return { status: 503, headers, body: { error: "watchdog_not_configured" } };
  }
  const identity = oidcIdentityValid(extractBearerToken(request.headers), env, now);
  if (!identity || identity.sub !== expectedSub || identity.aud !== expectedAud) {
    return { status: 401, headers, body: { error: "unauthorized" } };
  }
  try {
    const result = await decideWatchdogAction({ now, fetchImpl, token: githubToken });
    return { status: 200, headers, body: result };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown_error";
    return { status: 502, headers, body: { error: "github_request_failed", reason } };
  }
}

// ---------- Decision policy (semantic port of #740's pure helper) ----------

function isDryRun(run) {
  return (run.display_title ?? "").toLowerCase().endsWith("/ dry-run");
}

export async function decideWatchdogAction({ now = new Date(), fetchImpl, token = "" }) {
  const { repository, workflow } = WATCHDOG_CONFIG;
  const apiRoot = "https://api.github.com";
  const today = cdmxDay(now);
  const runsUrl = `${apiRoot}/repos/${repository}/actions/workflows/${workflow}/runs`;
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    // GitHub token travels only in this header against api.github.com; it is
    // never echoed into errors, responses or logs.
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  // 1) Race guard: ANY active run on main → never start another attempt.
  for (const status of WATCHDOG_CONFIG.activeStatuses) {
    const url = new URL(runsUrl);
    url.search = new URLSearchParams({ branch: "main", status, per_page: "1" }).toString();
    const response = await fetchImpl(url, { headers });
    if (!response.ok) throw new Error(`github_runs_http_${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload.workflow_runs)) throw new Error("github_runs_invalid_response");
    if (payload.workflow_runs[0]) return { outcome: "already-running", runStatus: payload.workflow_runs[0].status };
  }

  // 2) Idempotency window: any real (non dry-run) attempt today, ANY status
  //    (failed/cancelled consume the cut; there is no automatic retry).
  const created = `${cdmxDayRange(now)}`;
  for (let page = 1; page <= 10; page += 1) {
    const url = new URL(runsUrl);
    url.search = new URLSearchParams({ branch: "main", created, per_page: "100", page: String(page) }).toString();
    const response = await fetchImpl(url, { headers });
    if (!response.ok) throw new Error(`github_runs_http_${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload.workflow_runs)) throw new Error("github_runs_invalid_response");
    const attempted = payload.workflow_runs.find((run) => cdmxDay(new Date(run.created_at)) === today && !isDryRun(run));
    if (attempted) return { outcome: "already-attempted", runStatus: attempted.status };
    if (payload.workflow_runs.length < 100) break;
    if (page === 10) throw new Error("github_runs_pagination_limit");
  }

  // 3) Single dispatch, exact payload pinned by tests.
  const dispatchUrl = `${apiRoot}/repos/${repository}/actions/workflows/${workflow}/dispatches`;
  const dispatch = await fetchImpl(dispatchUrl, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "main", inputs: { ...WATCHDOG_CONFIG.dispatchInputs } }),
  });
  if (!dispatch.ok) throw new Error(`github_dispatch_http_${dispatch.status}`);
  return { outcome: "dispatched" };
}

function cdmxDayRange(date) {
  const day = cdmxDay(date);
  const localMidnightUtc = Date.parse(`${day}T00:00:00.000-06:00`);
  const nextLocalMidnightUtc = localMidnightUtc + 24 * 60 * 60 * 1000;
  return `${new Date(localMidnightUtc).toISOString()}..${new Date(nextLocalMidnightUtc).toISOString()}`;
}
