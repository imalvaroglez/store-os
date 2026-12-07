# CI Rules and Composition Gates Implementation Plan

> **For agentic workers:** Implement sequentially in this session. Steps use checkbox syntax for tracking.

**Goal:** Make mandatory rules suites auditable, fail closed on omissions, and validate the exact composed merge tree before it can enter `main`.

**Architecture:** Replace the three parallel shell arrays with one checked-in manifest and a Node validator that compares it with all rules/emulator test files. The runner will execute every mandatory manifest entry and emit a compact run summary. CI will support GitHub merge queue candidates and expose one always-run aggregate gate that distinguishes an explicit no-op from a missing/skipped mandatory check.

**Tech Stack:** GitHub Actions, Bash, Node.js 22, Vitest, Firebase Emulator Suite, `node:test`.

**Spec:** User request, retrospective ej21 (2026-12-07), institutional memory findings for the #717/#718 composition regression, and publication evidence for 1.30.0/1.31.0.

## Global Constraints

- All Firebase tests use `store-os-dev` and local emulators only.
- Do not modify Firebase Hosting, pending Production secrets, or infrastructure decisions deferred to January.
- Do not merge or deploy.
- Preserve existing suite service groups and execute mandatory suites serially as today.
- Keep CI runtime flat by replacing current lists rather than duplicating emulator runs.

## Review Focus

- A missing manifest entry, missing file, duplicate entry, invalid suite class, or suite discovered without a manifest entry fails.
- A mandatory CI job skipped, cancelled, missing, or failed on a changed candidate cannot be reported as passed.
- Merge-queue CI checks the synthetic merge-group commit and its exact SHA.
- Evidence states workflow/run identity, candidate SHA, required gate results, and suite counts.
- Current main ruleset has no required checks or merge queue; document activation as a Release handoff after this PR is integrated so active PRs are not stranded.

## File Structure

- `scripts/rules-test-manifest.json`: canonical required suite list grouped by emulator services.
- `scripts/rules-test-manifest.mjs`: manifest validation and suite discovery.
- `scripts/rules-test-manifest.test.mjs`: parity and fail-closed regressions.
- `scripts/test-rules.sh`: consume the manifest; no silent `continue` for missing files.
- `scripts/ci-required-gates.mjs` and `.test.mjs`: aggregate required workflow outcomes and stable evidence summary.
- `.github/workflows/ci.yml`: `merge_group` trigger, required gate job, exact-SHA summary.
- `docs/testing-regression-gates.md` / `LOOPS.md`: composition and Testing/Release evidence protocol.

## Tasks

- [x] Record failing regressions for manifest drift, missing mandatory files, and skipped/missing CI gates.
- [x] Add canonical suite manifest and parity validator; confirm red tests become green.
- [x] Switch `test-rules.sh` to manifest-driven execution and report executed suites.
- [x] Add merge-group workflow support and an always-run fail-closed aggregate status.
- [x] Document exact-SHA evidence and Release activation of required status + merge queue.
- [x] Run focused contract tests and required Development baseline (`npm run typecheck`, `npm run test`, `npm run build`) plus rules suites as feasible; record complete results and costs.
- [ ] Commit, push a draft PR, update the story to Testing, and hand off exact SHA, evidence, and Release activation caveat.
