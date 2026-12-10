# Event-Driven Daily Release Fallback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add a post-CI event fallback so an eligible main candidate can publish without relying only on GitHub's delayed cron, while retaining one release per CDMX day and existing release gates.

**Architecture:** `release-window.yml` keeps its schedule and manual path and adds a tightly filtered `workflow_run` path for successful CI pushes to `main`. It verifies the event SHA is still the main tip, runs after the planned 06:00 CDMX preparation cutoff, skips if that day already published, and reuses the successful same-SHA CI through a separately verified ordinary-release input. The existing production deploy, version guard, rules parity, post-deploy verification, and tags remain authoritative.

**Tech Stack:** GitHub Actions, GitHub CLI, Node.js 22, Vitest.

**Spec:** [Issue #317](https://github.com/imalvaroglez/store-os/issues/317); [release-window runbook](../../runbook-release-window.md); [CI workflow](../../../.github/workflows/ci.yml).

## Global Constraints

- Production deploys stay exclusive to `main` and `release_production=true`.
- Reuse only CI jobs `build-test` and `rules-and-e2e` that succeeded on the exact current main SHA.
- The event fallback never checks out or runs code from the triggering payload SHA; it checks out trusted default-branch code and validates payload metadata.
- At most one verified production release is recorded per `America/Mexico_City` calendar day.
- No new service, credential, paid tier, or production data operation is introduced.
- Any failed or ambiguous check fails closed; cron and manual dispatch remain available.

## Review Focus

- A successful pull-request CI must never trigger production publication.
- A successful CI run for a stale SHA must not publish after `main` advances.
- A documentary-only CI run with skipped required suites must not qualify for reuse.
- Repeated CI completions and a delayed cron on the same date must not create a second release.
- Failed CI, release guard, rules parity, deployment, or post-deploy version verification must not write the daily success tag.

---

### Task 1: Test the event eligibility policy

**Files:**
- Create: `scripts/release-window-trigger.mjs`
- Test: `src/lib/releaseWindowDispatch.test.ts`

- [x] Add failing tests for a 06:43 successful main push before the 07:30 cron, wrong event/branch/conclusion, stale SHA, before-06:00 cutoff, and same-day tag.
- [x] Run the focused Vitest file and confirm each missing policy behavior fails.
- [x] Implement a small pure decision helper that emits eligibility, frozen SHA, and a skip reason.
- [x] Run the focused file and confirm all policy cases pass.

### Task 2: Reuse verified CI for ordinary release dispatch

**Files:**
- Modify: `.github/workflows/ci.yml`
- Modify: `scripts/release-window-dispatch.mjs`
- Test: `src/lib/releaseWindowDispatch.test.ts`

- [x] Add a failing mocked-dispatch test proving the reuse input is passed only when explicitly enabled.
- [x] Add a separate ordinary `release_reuse_ci` input and make suite skipping depend on the existing exact-SHA verifier; keep `sev1_reuse_ci` semantics exclusive to Sev-1.
- [x] Run the focused tests plus the verifier self-test; fail closed on missing/failed/stale suite evidence.

### Task 3: Add event fallback and daily idempotency

**Files:**
- Modify: `.github/workflows/release-window.yml`
- Modify: `scripts/release-window-dispatch.mjs`
- Test: `src/lib/releaseWindowDispatch.test.ts`

- [x] Add failing workflow-contract tests for `workflow_run` filters, trusted checkout, 06:00 preparation cutoff, reuse, concurrency, and daily tag ordering.
- [x] Add the `workflow_run` trigger, candidate eligibility step, and a `release-window/YYYY-MM-DD` idempotency tag written only after production version verification.
- [x] Preserve scheduled/manual behavior and the existing full-CI fallback when no reusable successful run exists.
- [x] Run focused tests and validate the workflow YAML.

### Task 4: Document operation and verify the candidate

**Files:**
- Modify: `docs/runbook-release-window.md`

- [x] Document event filters, same-SHA CI reuse, one-per-day behavior, expected queue delay, and recovery through scheduled/manual dispatch.
- [x] Run `npm run typecheck`, `npm run test`, `npm run build`, focused policy tests, workflow validation, and the relevant rules/CI gates; record exact results and limitations.
- [ ] Update the existing #317 PR/issue with the exact SHA and handoff; preserve the existing #740 draft and do not activate production.

Verification note: full tests passed with `PATH=/private/tmp/store-os-test-tools:$PATH npm run test`; a temporary wrapper selects classical `age-keygen` fixtures because installed age 1.4 defaults to post-quantum recipients that the existing Store OS validator intentionally does not accept. The final focused test after restoring the historical verifier filename passed 24/24. Typecheck/build and 13 verifier self-tests passed; both workflow YAML files parsed successfully. GitHub exact-SHA CI and Testing handoff remain pending until the PR is created.
