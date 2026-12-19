// #885 increment 2 — structural contract of the opt-in sev1-dispatch
// workflow. Assertions run on the raw YAML text following the repo's
// established convention (see checkExactShaCi.test.ts), so no YAML parser
// dependency is introduced. Every guard of the harness is asserted, not
// prose: shared production lock, opt-in automatic path, untrusted-content
// refusal, existing-guard reuse, and no direct production mutation.
// This test never dispatches anything.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const WORKFLOW_PATH = join(REPO_ROOT, ".github", "workflows", "sev1-dispatch.yml");
const raw = readFileSync(WORKFLOW_PATH, "utf8");

describe("sev1-dispatch workflow (#885 increment 2)", () => {
  it("declares the documented name and triggers", () => {
    expect(raw).toContain("name: sev1-dispatch");
    expect(raw).toMatch(/workflow_run:\s*[\s\S]*?workflows:\s*\[\s*"?CI"?\s*\]/);
    expect(raw).toMatch(/workflow_run:\s*[\s\S]*?types:\s*\[\s*"?completed"?\s*\]/);
    expect(raw).toMatch(/workflow_run:\s*[\s\S]*?branches:\s*\[\s*"?main"?\s*\]/);
    expect(raw).toContain("workflow_dispatch:");
    expect(raw).toMatch(/dry_run:\s*[\s\S]{0,200}?default:\s*true/);
  });

  it("shares the exclusive production lock with the ordinary train and never cancels it", () => {
    expect(raw).toMatch(/concurrency:\s*[\s\S]{0,200}?group:\s*release-window/);
    expect(raw).toMatch(/concurrency:\s*[\s\S]{0,200}?cancel-in-progress:\s*false/);
  });

  it("requests least privileges", () => {
    expect(raw).toContain("contents: read");
    expect(raw).toContain("actions: write");
  });

  it("refuses untrusted workflow_run content and keeps the automatic path opt-in", () => {
    expect(raw).toContain("github.event_name == 'workflow_dispatch'");
    expect(raw).toContain("vars.SEV1_EVENT_DISPATCH_ENABLED == 'true'");
    expect(raw).toContain("github.event.workflow_run.event == 'push'");
    expect(raw).toContain("github.event.workflow_run.head_branch == 'main'");
    expect(raw).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository",
    );
    expect(raw).toContain("github.event.workflow_run.conclusion == 'success'");
  });

  it("checks out only the trusted local main, never the event payload ref", () => {
    const checkouts = raw.match(/uses:\s*actions\/checkout/g) ?? [];
    expect(checkouts.length).toBe(1);
    expect(raw).toMatch(/actions\/checkout[\s\S]{0,300}?ref:\s*main/);
    expect(raw).toMatch(/actions\/checkout[\s\S]{0,300}?fetch-depth:\s*0/);
  });

  it("decides through the tested pure contract and writes no direct production mutation", () => {
    expect(raw).toContain("node scripts/sev1-dispatch-decision.mjs --evaluate");
    expect(raw).toContain("node scripts/release-window-dispatch.mjs");
    expect(raw).toContain("steps.decision.outputs.sha");
    expect(raw).toContain("steps.decision.outputs.dispatch == 'true'");
    expect(raw).toContain("steps.decision.outputs.dry_run == 'false'");
    expect(raw).not.toMatch(/firebase deploy|vercel deploy|vercel promote/);
    expect(raw).not.toContain("sev1_reuse_tree");
  });

  it("reuses suites only through the existing fail-closed exact-SHA verifier", () => {
    expect(raw).toContain("node scripts/check-sev1-ci-reuse.cjs --repo");
    expect(raw).toContain("steps.reuse.outputs.reuse_ci");
  });

  it("bounds the lock hold and documents the dry-run plan without execution", () => {
    expect(raw).toMatch(/timeout-minutes:\s*75/);
    expect(raw).toContain("steps.decision.outputs.dry_run == 'true'");
    expect(raw).toContain("NADA se despachó");
  });
});
