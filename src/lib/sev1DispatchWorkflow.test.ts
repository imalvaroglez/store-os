// #885 increment 2 — structural contract of the opt-in sev1-dispatch
// workflow. The YAML is really parsed (catches syntax errors) and every
// guard of the harness is asserted on the parsed structure, not on prose:
// shared production lock, opt-in automatic path, untrusted-content refusal,
// existing-guard reuse, and no direct production mutation from this file.
// This test never dispatches anything.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const WORKFLOW_PATH = join(REPO_ROOT, ".github", "workflows", "sev1-dispatch.yml");

type Workflow = {
  name?: string;
  true?: Record<string, unknown>;
  on?: Record<string, unknown>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  permissions?: Record<string, string>;
  jobs?: Record<
    string,
    {
      if?: string;
      "timeout-minutes"?: number;
      steps?: Array<Record<string, unknown>>;
    }
  >;
};

const raw = readFileSync(WORKFLOW_PATH, "utf8");
const workflow = parse(raw) as Workflow;
// The `on` key may be parsed as the YAML 1.1 boolean `true` depending on the
// schema; both shapes must expose the same triggers.
const triggers = (workflow.on ?? workflow.true) as Record<string, any>;
const job = workflow.jobs?.sev1;
const steps = job?.steps ?? [];
const stepByName = (name: string) => steps.find((step) => step.name === name);
const stepRun = (name: string) => String(stepByName(name)?.run ?? "");

describe("sev1-dispatch workflow (#885 increment 2)", () => {
  it("parses as YAML with the documented name", () => {
    expect(workflow.name).toBe("sev1-dispatch");
  });

  it("triggers on the CI push-of-main completion and on an explicit manual dispatch", () => {
    const workflowRun = triggers?.workflow_run as any;
    expect(workflowRun.workflows).toContain("CI");
    expect(workflowRun.types).toContain("completed");
    expect(workflowRun.branches).toContain("main");
    const dispatch = triggers?.workflow_dispatch as any;
    expect(dispatch.inputs.dry_run.default).toBe(true);
    expect(dispatch.inputs.incident_id.required).toBe(false);
  });

  it("shares the exclusive production lock with the ordinary train and never cancels it", () => {
    expect(workflow.concurrency?.group).toBe("release-window");
    expect(workflow.concurrency?.["cancel-in-progress"]).toBe(false);
  });

  it("requests the least privileges and never writes Git from the harness", () => {
    expect(workflow.permissions?.contents).toBe("read");
    expect(workflow.permissions?.actions).toBe("write");
  });

  it("refuses untrusted workflow_run content and keeps the automatic path opt-in", () => {
    const jobIf = job?.if ?? "";
    expect(jobIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(jobIf).toContain("vars.SEV1_EVENT_DISPATCH_ENABLED == 'true'");
    expect(jobIf).toContain("github.event.workflow_run.event == 'push'");
    expect(jobIf).toContain("github.event.workflow_run.head_branch == 'main'");
    expect(jobIf).toContain("github.event.workflow_run.head_repository.full_name == github.repository");
    expect(jobIf).toContain("github.event.workflow_run.conclusion == 'success'");
  });

  it("checks out only the trusted local main, never the event payload ref", () => {
    const checkouts = steps.filter((step) => String(step.uses ?? "").startsWith("actions/checkout"));
    expect(checkouts).toHaveLength(1);
    const withRef = checkouts[0].with as Record<string, unknown>;
    expect(withRef.ref).toBe("main");
    expect(withRef["fetch-depth"]).toBe(0);
  });

  it("decides through the tested pure contract and writes no direct production mutation", () => {
    expect(stepRun("Decidir sobre compuertas acreditadas (fail-closed, jamás ejecuta remoto)")).toContain(
      "node scripts/sev1-dispatch-decision.mjs --evaluate"
    );
    const dispatch = stepByName("Despachar vía urgente acreditada (contrato probado de la ventana)");
    expect(String(dispatch?.run ?? "")).toBe("node scripts/release-window-dispatch.mjs");
    const dispatchEnv = dispatch?.env as Record<string, unknown>;
    expect(dispatchEnv.FROZEN_SHA).toBe("${{ steps.decision.outputs.sha }}");
    expect(String(dispatch?.if ?? "")).toContain("steps.decision.outputs.dispatch == 'true'");
    expect(String(dispatch?.if ?? "")).toContain("steps.decision.outputs.dry_run == 'false'");
    const fullText = raw;
    expect(fullText).not.toMatch(/firebase deploy|vercel deploy|vercel promote/);
    expect(fullText).not.toContain("sev1_reuse_tree");
  });

  it("reuses suites only through the existing fail-closed exact-SHA verifier", () => {
    const reuse = stepByName("Verificar reuso de suites del SHA acreditado (guard vigente, falla cerrado)");
    expect(String(reuse?.run ?? "")).toContain("node scripts/check-sev1-ci-reuse.cjs --repo");
    expect(String(reuse?.if ?? "")).toContain("steps.decision.outputs.dispatch == 'true'");
    const dispatchEnv = stepByName("Despachar vía urgente acreditada (contrato probado de la ventana)")
      ?.env as Record<string, unknown>;
    expect(dispatchEnv.RELEASE_REUSE_CI).toBe("${{ steps.reuse.outputs.reuse_ci }}");
  });

  it("bounds the lock hold and documents the dry-run plan without execution", () => {
    expect(job?.["timeout-minutes"]).toBe(75);
    const dryRun = stepByName("Ensayo (dry-run) — plan documentado sin ejecución");
    expect(String(dryRun?.if ?? "")).toContain("steps.decision.outputs.dry_run == 'true'");
    expect(String(dryRun?.run ?? "")).toContain("NADA se despachó");
  });
});
