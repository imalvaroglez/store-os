// #744 preparation — synthetic test harness for the Functions v2 + Cloud
// Scheduler watchdog. Pure unit tests: fake scheduler payloads, a mutable
// fake GitHub, injected clock. NO network, NO emulators, NO deploy, NO
// secrets. Pins the exact behaviors the real migration must preserve
// (semantic port of PR #740 over the #317 contract).
//
// Run: node --test scripts/watchdog-v2/contract.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  WATCHDOG_CONFIG,
  cdmxCutToUtc,
  cdmxDay,
  decideWatchdogAction,
  extractBearerToken,
  handleWatchdogRequest,
  tokenEquals,
} from "./contract.mjs";

// ---------- fixtures ----------

export const SCHEDULER_SUB = "release-watchdog-scheduler@store-os-dev.iam.gserviceaccount.com";
export const FUNCTION_AUDIENCE = "https://us-east1-store-os-dev.cloudfunctions.net/releaseWindowWatchdog";
/** The fixed "today" the harness and the fake GitHub share (2026-12-18). */
const NOW = new Date("2026-12-18T15:30:00.000Z");

/** OIDC-shaped bearer token as Cloud Scheduler sends it (JWT form). */
function oidcToken({ sub = SCHEDULER_SUB, aud = FUNCTION_AUDIENCE, exp = 1893456000 } = {}) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const payload = { aud, sub, exp };
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payload)}.SIG`;
}

const VALID_ENV = Object.freeze({
  GITHUB_RELEASE_TOKEN: "ghp_release_token_secret",
  WATCHDOG_EXPECTED_INVOKER_SUB: SCHEDULER_SUB,
  WATCHDOG_EXPECTED_AUDIENCE: FUNCTION_AUDIENCE,
});

/** Mutable fake GitHub: routes by URL shape, records dispatches, can fail.
 *  Fixture runs may be given directly (activeRuns/todayRuns) or as a live
 *  `state` object that tests mutate between invocations to model the passage
 *  of time / run lifecycle; the state is read on EVERY call. */
function fakeGitHub({ activeRuns = [], todayRuns = [], state = null, failRunsStatus = null, failDispatchStatus = null, invalidRunsJson = false } = {}) {
  const live = state ?? { activeRuns, todayRuns };
  const dispatches = [];
  const seen = [];
  const todayIso = NOW.toISOString();
  const runFactory = (r) => ({
    created_at: todayIso,
    display_title: "",
    event: "schedule",
    status: "completed",
    ...r,
  });
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    seen.push({ url, init });
    if (url.includes("/dispatches")) {
      if (failDispatchStatus) return { ok: false, status: failDispatchStatus };
      dispatches.push(JSON.parse(init.body ?? "{}"));
      return { ok: true, status: 204 };
    }
    if (url.includes("/runs")) {
      if (failRunsStatus) return { ok: false, status: failRunsStatus };
      if (invalidRunsJson) return { ok: true, status: 200, json: async () => ({ nope: true }) };
      const status = new URL(url).searchParams.get("status");
      if (status) {
        const match = live.activeRuns.map(runFactory).find((r) => r.status === status);
        return { ok: true, status: 200, json: async () => ({ workflow_runs: match ? [match] : [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ workflow_runs: live.todayRuns.map(runFactory), total_count: live.todayRuns.length }) };
    }
    return { ok: false, status: 404 };
  };
  return { fetchImpl, dispatches, seen };
}

function schedulerRequest({ method = "POST", token = oidcToken() } = {}) {
  return { method, headers: token ? { Authorization: `Bearer ${token}`, "X-Scheduler-Job": "release-window-watchdog" } : {} };
}

async function invoke(fake, request, { env = VALID_ENV, now = NOW } = {}) {
  return handleWatchdogRequest(request, { env, fetchImpl: fake.fetchImpl, now });
}

// ---------- configuration pins (one instance, two cuts) ----------

test("exactly ONE logical watchdog for all stores, workflow and repository pinned", () => {
  assert.equal(WATCHDOG_CONFIG.repository, "imalvaroglez/store-os");
  assert.equal(WATCHDOG_CONFIG.workflow, "release-window.yml");
  assert.equal(WATCHDOG_CONFIG.timeZone, "America/Mexico_City");
  // Not a per-store watchdog: the config carries no store dimension.
  assert.ok(!("stores" in WATCHDOG_CONFIG));
});

test("the two PO-approved cuts map to fixed UTC-6 (no DST): 03:00→09:00Z, 04:00→10:00Z", () => {
  assert.deepEqual(WATCHDOG_CONFIG.cutsCdmx, ["03:00", "04:00"]);
  assert.equal(WATCHDOG_CONFIG.cdmxUtcOffsetMinutes, -360);
  // Same mapping in winter and summer dates — Mexico abolished DST in 2022.
  for (const date of [new Date("2026-01-15T12:00:00Z"), new Date("2026-07-15T12:00:00Z"), new Date("2026-12-18T15:30:00Z")]) {
    assert.match(cdmxCutToUtc("03:00", date), /T09:00:00\.000Z$/);
    assert.match(cdmxCutToUtc("04:00", date), /T10:00:00\.000Z$/);
  }
});

test("CDMX day boundaries: 05:59Z is the previous local day; 06:00Z starts the local day", () => {
  assert.equal(cdmxDay(new Date("2026-12-18T05:59:59.000Z")), "2026-12-17");
  assert.equal(cdmxDay(new Date("2026-12-18T06:00:00.000Z")), "2026-12-18");
});

// ---------- HTTP gate: scheduler-shaped requests ----------

test("only the scheduler method is allowed; anything else is 405 with no GitHub call", async () => {
  for (const method of ["GET", "PUT", "DELETE"]) {
    const fake = fakeGitHub();
    const res = await invoke(fake, schedulerRequest({ method }));
    assert.equal(res.status, 405);
    assert.equal(res.body.error, "method_not_allowed");
    assert.equal(fake.seen.length, 0, "ninguna llamada a GitHub antes de pasar la compuerta");
  }
  const post = await invoke(fakeGitHub(), schedulerRequest({ method: "POST" }));
  assert.ok(post.status !== 405);
});

test("unconfigured function answers 503 and never touches GitHub (fail-closed)", async () => {
  const fake = fakeGitHub();
  const partialEnvs = [
    {},
    { GITHUB_RELEASE_TOKEN: VALID_ENV.GITHUB_RELEASE_TOKEN },
    { GITHUB_RELEASE_TOKEN: VALID_ENV.GITHUB_RELEASE_TOKEN, WATCHDOG_EXPECTED_INVOKER_SUB: SCHEDULER_SUB },
  ];
  for (const env of partialEnvs) {
    const res = await invoke(fake, schedulerRequest(), { env });
    assert.equal(res.status, 503);
    assert.equal(res.body.error, "watchdog_not_configured");
  }
  assert.equal(fake.seen.length, 0);
});

test("invalid OIDC identities are 401 with no GitHub call (wrong sub, wrong audience, expired, malformed, missing)", async () => {
  const fake = fakeGitHub();
  const cases = {
    "wrong sub": oidcToken({ sub: "attacker@evil.example" }),
    "wrong audience": oidcToken({ aud: "https://other-project.cloudfunctions.net/other" }),
    "expired": oidcToken({ exp: 1600000000 }),
    "not a jwt": "garbage-token",
    "empty": "",
  };
  for (const [name, token] of Object.entries(cases)) {
    const res = await invoke(fake, schedulerRequest({ token: token || null }));
    assert.equal(res.status, 401, `${name} debe ser 401`);
  }
  const noHeader = await invoke(fake, schedulerRequest({ token: null }));
  assert.equal(noHeader.status, 401);
  assert.equal(fake.seen.length, 0, "ninguna identidad inválida llega a GitHub");
  assert.equal(extractBearerToken({}), "");
  assert.equal(extractBearerToken({ authorization: "Basic abc" }), "");
});

test("a valid scheduler OIDC payload (sub, audience, not expired) passes the gate", async () => {
  const fake = fakeGitHub({ activeRuns: [{ status: "queued" }] });
  const res = await invoke(fake, schedulerRequest());
  assert.equal(res.status, 200);
  assert.equal(res.body.outcome, "already-running");
  assert.equal(fake.seen.length > 0, true);
});

test("timing-safe token comparison (preserved #740 utility) is length-guarded and never throws", () => {
  assert.equal(tokenEquals("abc", "abc"), true);
  assert.equal(tokenEquals("abc", "abd"), false);
  assert.equal(tokenEquals("abc", "abcdefgh"), false);
  assert.equal(tokenEquals("", ""), true);
});

// ---------- decision policy: the #740 matrix over fake GitHub ----------

test("an active run (queued/in_progress/waiting) → already-running, never dispatches (race guard)", async () => {
  for (const status of WATCHDOG_CONFIG.activeStatuses) {
    const fake = fakeGitHub({ activeRuns: [{ status }] });
    const res = await invoke(fake, schedulerRequest());
    assert.equal(res.status, 200);
    assert.equal(res.body.outcome, "already-running");
    assert.equal(res.body.runStatus, status);
    assert.equal(fake.dispatches.length, 0, `estado ${status} debe bloquear el despacho`);
  }
});

test("a FAILED attempt today consumes the cut: already-attempted, no automatic retry", async () => {
  const fake = fakeGitHub({ todayRuns: [{ status: "failure" }] });
  const res = await invoke(fake, schedulerRequest());
  assert.equal(res.body.outcome, "already-attempted");
  assert.equal(res.body.runStatus, "failure");
  assert.equal(fake.dispatches.length, 0);
});

test("a CANCELLED attempt today consumes the cut: already-attempted, no automatic retry", async () => {
  const fake = fakeGitHub({ todayRuns: [{ status: "cancelled" }] });
  const res = await invoke(fake, schedulerRequest());
  assert.equal(res.body.outcome, "already-attempted");
  assert.equal(res.body.runStatus, "cancelled");
  assert.equal(fake.dispatches.length, 0);
});

test("a SUCCESSFUL attempt today → already-attempted (one release window per day)", async () => {
  const fake = fakeGitHub({ todayRuns: [{ status: "success" }] });
  const res = await invoke(fake, schedulerRequest());
  assert.equal(res.body.outcome, "already-attempted");
  assert.equal(fake.dispatches.length, 0);
});

test("dry-runs are NEVER counted as attempts: dispatch happens despite a dry-run today", async () => {
  const fake = fakeGitHub({ todayRuns: [{ status: "success", display_title: "1.39.1 / dry-run" }] });
  const res = await invoke(fake, schedulerRequest());
  assert.equal(res.body.outcome, "dispatched");
  assert.equal(fake.dispatches.length, 1);
});

test("no candidate and no attempt → exactly one dispatch with the pinned payload", async () => {
  const fake = fakeGitHub();
  const res = await invoke(fake, schedulerRequest());
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { outcome: "dispatched" });
  assert.equal(fake.dispatches.length, 1);
  assert.deepEqual(fake.dispatches[0], { ref: "main", inputs: { watchdog: "true", dry_run: "false" } });
  const dispatchCall = fake.seen.find((c) => c.url.includes("/dispatches"));
  assert.equal(dispatchCall.init.method, "POST");
  assert.match(dispatchCall.url, /\/repos\/imalvaroglez\/store-os\/actions\/workflows\/release-window\.yml\/dispatches$/);
  // GitHub token travels ONLY in the api.github.com Authorization header.
  const runCall = fake.seen.find((c) => !c.url.includes("/dispatches"));
  assert.equal(runCall.init.headers.Authorization, `Bearer ${VALID_ENV.GITHUB_RELEASE_TOKEN}`);
});

test("repeated delivery (04:00 cut after 03:00 dispatch) never dispatches twice (idempotency)", async () => {
  // Lifecycle: first invocation dispatches; the dispatched run becomes visible
  // to the second invocation as an active run.
  const state = { activeRuns: [], todayRuns: [] };
  const fake = fakeGitHub({ state });
  const first = await invoke(fake, schedulerRequest(), { now: new Date("2026-12-18T15:00:00.000Z") }); // 09:00 CDMX cut
  assert.equal(first.body.outcome, "dispatched");
  state.activeRuns = [{ status: "queued" }];
  const second = await invoke(fake, schedulerRequest(), { now: new Date("2026-12-18T16:00:00.000Z") }); // 10:00 CDMX cut
  assert.equal(second.body.outcome, "already-running");
  assert.equal(fake.dispatches.length, 1, "una sola ejecución lógica por día");
  // Once it finishes, the completed run still consumes the day.
  state.activeRuns = [];
  state.todayRuns = [{ status: "success" }];
  const third = await invoke(fake, schedulerRequest(), { now: new Date("2026-12-18T17:00:00.000Z") });
  assert.equal(third.body.outcome, "already-attempted");
  assert.equal(fake.dispatches.length, 1);
});

test("GitHub failures fail closed: 502, opaque reason, no partial dispatch, no secret in the body", async () => {
  const runsFail = fakeGitHub({ failRunsStatus: 500 });
  const resRuns = await invoke(runsFail, schedulerRequest());
  assert.equal(resRuns.status, 502);
  assert.equal(resRuns.body.error, "github_request_failed");
  assert.match(resRuns.body.reason, /github_runs_http_500/);
  assert.equal(runsFail.dispatches.length, 0);
  assert.ok(!JSON.stringify(resRuns.body).includes(VALID_ENV.GITHUB_RELEASE_TOKEN), "el token nunca aparece en la respuesta");

  const dispatchFail = fakeGitHub({ failDispatchStatus: 403 });
  const resDispatch = await invoke(dispatchFail, schedulerRequest());
  assert.equal(resDispatch.status, 502);
  assert.match(resDispatch.body.reason, /github_dispatch_http_403/);
  assert.equal(dispatchFail.dispatches.length, 0, "un despacho fallido no se registra como hecho");

  const invalid = fakeGitHub({ invalidRunsJson: true });
  const resInvalid = await invoke(invalid, schedulerRequest());
  assert.equal(resInvalid.status, 502);
  assert.match(resInvalid.body.reason, /github_runs_invalid_response/);
});

test("every response carries Cache-Control: no-store", async () => {
  const fake = fakeGitHub();
  const cases = [
    [await invoke(fake, schedulerRequest({ method: "GET" })), "405"],
    [await invoke(fake, schedulerRequest({ token: null })), "401"],
    [await invoke(fake, schedulerRequest(), { env: {} }), "503"],
    [await invoke(fake, schedulerRequest()), "200"],
    [await invoke(fakeGitHub({ failRunsStatus: 500 }), schedulerRequest()), "502"],
  ];
  for (const [res] of cases) {
    assert.equal(res.headers["Cache-Control"], "no-store");
  }
});

test("decision policy used directly (v2 lifecycle without HTTP wrapper) returns the same outcomes", async () => {
  const dispatched = await decideWatchdogAction({ fetchImpl: fakeGitHub().fetchImpl, now: new Date("2026-12-18T15:30:00Z"), token: VALID_ENV.GITHUB_RELEASE_TOKEN });
  assert.equal(dispatched.outcome, "dispatched");
  const guarded = await decideWatchdogAction({ fetchImpl: fakeGitHub({ activeRuns: [{ status: "in_progress" }] }).fetchImpl, now: new Date("2026-12-18T15:30:00Z") });
  assert.equal(guarded.outcome, "already-running");
});
