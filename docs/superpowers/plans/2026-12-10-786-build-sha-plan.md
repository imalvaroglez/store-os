# #786 Development build SHA Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ensure Development and Production diagnostic builds carry the exact checkout SHA in both the HTML marker and `__BUILD_SHA__`.

**Architecture:** Extend the existing Vite `resolveBuildSha` path; preserve its override and fail-safe behavior. Test the resolver and the shared marker contract without network or cloud services.

**Tech Stack:** Vite, TypeScript, Vitest, Node.js.

**Spec:** [2026-12-10-786-build-sha-design.md](../specs/2026-12-10-786-build-sha-design.md)

## Global Constraints

- Keep one resolver for `x-build` and `__BUILD_SHA__`.
- `STORE_OS_BUILD_SHA` wins when set.
- Resolve checkout SHA in Development and Production.
- Add no cloud calls, services, IAM, storage, or capture.
- Keep #797 at SHA `36325c21d5c2892c1f294f1f0d2da438d88846c3` unchanged.

## Review Focus

- Development build must report a real checkout SHA rather than `dev`.
- Explicit test override must still win.
- Missing Git metadata must not crash Vite configuration.
- Both HTML and JavaScript build markers must agree.
- This change must not activate or invoke cloud diagnostics.

---

### Task 1: Resolve the checkout SHA in all build modes

**Files:**
- Modify: `vite.config.ts`
- Modify: `src/lib/buildIdentity.test.ts`
- Test: `src/lib/buildIdentity.test.ts`

**Interfaces:**
- Consumes: `resolveBuildSha(env: NodeJS.ProcessEnv): string`
- Produces: same API, resolving the checkout SHA in Development and Production.

- [x] Update the development test to expect `git rev-parse --short HEAD` rather than `dev`; run it and confirm the expected failure.
- [x] Test the no-Git-metadata development and production fallbacks and the explicit override.
- [x] Implement the shared resolver behavior in `vite.config.ts`.
- [x] Run the focused identity test (5/5), typecheck, full test suite and build. Full tests passed with local age 1.4 fixture wrappers; no application files were changed by the wrappers.
- [ ] Local Firebase Emulator E2E could not start because port 8080 was already held by an unknown Java process; it was left untouched. Parent #797 has exact-SHA CI emulator evidence; this stacked PR's CI must run before handoff.
- [ ] Review the diff, confirm no cloud capture or IAM/deployment changes, commit and push the stacked branch, then open a draft PR against #797.
