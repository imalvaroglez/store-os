import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildReleaseComponentReport, renderReleaseComponentReport } from "../../scripts/release-components-report.mjs";

const candidateSha = "a".repeat(40);
const previousSha = "b".repeat(40);

function report(overrides: Record<string, unknown> = {}) {
  return buildReleaseComponentReport({
    candidateSha,
    candidateVersion: "1.27.0",
    previousSha,
    project: "store-os-f7cf8",
    observedAt: "2026-12-03T20:00:00Z",
    runUrl: "https://github.com/example/repo/actions/runs/1",
    jobResults: { functions: "failure", rules: "skipped", frontend: "skipped" },
    frontend: { ready: true, target: "production", sourceSha: candidateSha, publicVersion: "1.27.0", deploymentVersion: "1.27.0", deployment: "dpl_123", url: "https://store-os-alpha.vercel.app", source: "Vercel metadata" },
    functions: [{ name: "applyCredit", revision: "applycredit-00042-abc", traffic: [{ revision: "applycredit-00042-abc", percent: 95 }, { revision: "applycredit-00041-def", percent: 5 }], sourceVersion: "f".repeat(40) }],
    rules: { firestore: { releaseId: "projects/store-os-f7cf8/releases/cloud.firestore", rulesetId: "projects/store-os-f7cf8/rulesets/abc", observedAt: "2026-12-03T20:00:00Z" } },
    ...overrides,
  });
}

describe("release component report", () => {
  it("associates frontend only with an exact candidate SHA", () => {
    expect(report().frontend.state).toBe("cambiado");
    expect(report({ frontend: { ready: true, target: "production", sourceSha: previousSha, publicVersion: "1.26.0", deploymentVersion: "1.26.0" } }).frontend.state).toBe("preservado");
    expect(report({ frontend: { ready: true, target: "production", sourceSha: "c".repeat(40), publicVersion: "1.27.0", deploymentVersion: "1.27.0" } }).frontend.state).toBe("desconocido");
    expect(report({ frontend: { ready: true, target: "preview", sourceSha: candidateSha, publicVersion: "1.27.0", deploymentVersion: "1.27.0" } }).frontend.state).toBe("desconocido");
    expect(report({ frontend: { ready: true, target: "production", sourceSha: candidateSha, publicVersion: "1.26.0", deploymentVersion: "1.27.0" } }).frontend.state).toBe("desconocido");
  });

  it("does not infer effective versions from successful or failed job results", () => {
    expect(report({ jobResults: { frontend: "success", functions: "failure", rules: "success" } }).frontend.state).toBe("cambiado");
    expect(report({ frontend: null, jobResults: { frontend: "success" } }).frontend.state).toBe("desconocido");
    expect(report({ frontend: null }).frontend.reason).toMatch(/READY/i);
  });

  it("preserves every traffic split and leaves missing revisions or traffic unknown", () => {
    const result = report();
    const fn = result.functions.find((entry: any) => entry.name === "applyCredit");
    expect(fn.trafficSummary).toBe("applycredit-00042-abc: 95%, applycredit-00041-def: 5%");
    expect(fn.state).toBe("desconocido");
    expect(fn.sourceVersion).toBe("f".repeat(40));
    expect(result.functions.find((entry: any) => entry.name === "releaseCredit").state).toBe("desconocido");
  });

  it("leaves traffic splits with missing or invalid percentages incomplete", () => {
    const result = report({ functions: [{ name: "applyCredit", revision: "applycredit-00042-abc", sourceSha: candidateSha, traffic: [{ revision: "applycredit-00042-abc", percent: 100 }, { revision: "applycredit-00041-def", percent: null }] }] });
    const fn = result.functions.find((entry: any) => entry.name === "applyCredit");
    expect(fn.state).toBe("desconocido");
    expect(fn.trafficSummary).toContain("porcentaje desconocido");
    expect(fn.reason).toMatch(/detén la confirmación/i);
  });

  it("does not infer a source SHA from bundle hashes in a pre-deployment snapshot", () => {
    const current = { name: "applyCredit", revision: "applycredit-00042-abc", traffic: [{ revision: "applycredit-00042-abc", percent: 100 }], sourceVersion: "f".repeat(40) };
    const previousFunctions = [{ name: "applyCredit", sourceVersion: "e".repeat(40) }];
    expect(report({ functions: [current], previousFunctions }).functions.find((item: any) => item.name === "applyCredit").state).toBe("desconocido");
    expect(report({ functions: [current], previousFunctions: [{ name: "applyCredit", sourceVersion: "f".repeat(40) }] }).functions.find((item: any) => item.name === "applyCredit").state).toBe("desconocido");
    expect(report({ functions: [current], previousFunctions: null }).functions.find((item: any) => item.name === "applyCredit").state).toBe("desconocido");
    expect(report({ functions: [{ ...current, sourceSha: candidateSha }], previousFunctions }).functions.find((item: any) => item.name === "applyCredit").state).toBe("cambiado");
    expect(report({ functions: [{ ...current, sourceSha: previousSha }], previousFunctions }).functions.find((item: any) => item.name === "applyCredit").state).toBe("preservado");
  });

  it("keeps same-name Cloud Run functions distinct by region without inferring a source SHA", () => {
    const result = report({
      functions: [
        { name: "applyCredit", region: "us-central1", revision: "applycredit-c1", traffic: [{ revision: "applycredit-c1", percent: 100 }], sourceVersion: "f".repeat(40) },
        { name: "applyCredit", region: "us-east1", revision: "applycredit-e1", traffic: [{ revision: "applycredit-e1", percent: 100 }], sourceVersion: "e".repeat(40) },
      ],
      previousFunctions: [
        { name: "applyCredit", region: "us-central1", sourceVersion: "f".repeat(40) },
        { name: "applyCredit", region: "us-east1", sourceVersion: "d".repeat(40) },
      ],
    }).functions.filter((item: any) => item.name === "applyCredit");

    expect(result).toHaveLength(2);
    expect(result.map((item: any) => item.region).sort()).toEqual(["us-central1", "us-east1"]);
    expect(result.find((item: any) => item.region === "us-central1").previousSourceVersion).toBe("f".repeat(40));
    expect(result.find((item: any) => item.region === "us-east1").previousSourceVersion).toBe("d".repeat(40));
    expect(result.every((item: any) => item.state === "desconocido")).toBe(true);
  });

  it("keeps the retained import function visible when the effective API list is unavailable", () => {
    const retained = report({ functions: [] }).functions.find((item: any) => item.name === "importPurchasePdf");
    expect(retained).toMatchObject({ kind: "retenida", state: "desconocido" });
  });

  it("labels skipped evidence as unverified and gives the release runbook next step", () => {
    const markdown = renderReleaseComponentReport(report({ frontend: null }));
    expect(markdown).toContain("No verificado");
    expect(markdown).toContain("#684");
  });

  it("makes build and rules results explicit job dependencies and never falls back to a stale local release tag", () => {
    const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
    const job = workflow.match(/  release-components-report:\n([\s\S]*?)(?=\n  [a-z][a-z0-9-]*:\n|$)/)?.[1] || "";
    expect(job).toMatch(/needs:.*build-test.*rules-and-e2e/);
    expect(job).toContain("git ls-remote");
    expect(job).not.toMatch(/git fetch[^\n]*release\/last[^\n]*\|\| true/);
    expect(job).toContain("google-github-actions/auth@v2");
    expect(job).toContain("secrets.FIREBASE_PROD_SERVICE_ACCOUNT_JSON");
    expect(workflow).toContain("functions.filter((fn) => /^[A-Za-z0-9_-]{1,63}$/.test(fn.id || \"\")");
    expect(workflow).not.toMatch(/functions\.filter\(\(fn\) => [^\n]*fn\.hash[^\n]*\.map/);
  });

  it("does not infer a source SHA from changed rules release IDs", () => {
    const result = report();
    expect(result.rules.find((item: any) => item.kind === "firestore").state).toBe("desconocido");
    expect(result.rules.find((item: any) => item.kind === "storage").state).toBe("desconocido");
    const currentRules = { firestore: { releaseId: "fs-release", rulesetId: "fs-new" }, storage: { releaseId: "storage-release", rulesetId: "storage-old" } };
    const previousRules = { firestore: { releaseId: "fs-release", rulesetId: "fs-old" }, storage: { releaseId: "storage-release", rulesetId: "storage-old" } };
    const compared = report({ rules: currentRules, previousRules });
    expect(compared.rules.find((item: any) => item.kind === "firestore").state).toBe("desconocido");
    expect(compared.rules.find((item: any) => item.kind === "storage").state).toBe("desconocido");
    expect(report({ rules: { firestore: { ...currentRules.firestore, sourceSha: candidateSha } } }).rules.find((item: any) => item.kind === "firestore").state).toBe("cambiado");
    expect(report({ rules: { firestore: { ambiguous: true } } }).rules.find((item: any) => item.kind === "firestore").reason).toMatch(/detén la confirmación/i);
  });

  it("records a partial release without treating old rules or frontend as the candidate", () => {
    const result = report({
      frontend: { ready: true, target: "production", sourceSha: previousSha, publicVersion: "1.26.0", deploymentVersion: "1.26.0" },
      functions: [
        { name: "applyCredit", revision: "applycredit-00042-abc", traffic: [{ revision: "applycredit-00042-abc", percent: 100 }] },
        { name: "releaseCredit", revision: "releasecredit-00038-def", traffic: [{ revision: "releasecredit-00038-def", percent: 100 }], sourceSha: previousSha },
      ],
      rules: {
        firestore: { releaseId: "projects/store-os-f7cf8/releases/cloud.firestore", rulesetId: "projects/store-os-f7cf8/rulesets/old-fs" },
        storage: { releaseId: "projects/store-os-f7cf8/releases/firebase.storage/store-os.firebasestorage.app", rulesetId: "projects/store-os-f7cf8/rulesets/old-storage" },
      },
    });
    expect(result.frontend.state).toBe("preservado");
    expect(result.functions.find((item: any) => item.name === "applyCredit").state).toBe("desconocido");
    expect(result.functions.find((item: any) => item.name === "releaseCredit").state).toBe("preservado");
    expect(result.rules.every((item: any) => item.state === "desconocido")).toBe(true);
    expect(result.functions.find((item: any) => item.name === "applyCredit").reason).toMatch(/detén la confirmación/i);
  });

  it("rejects unknown Firebase projects and malformed SHA values", () => {
    expect(report({ project: "production-other" }).project).toBeNull();
    expect(report({ candidateSha: "not-a-sha", frontend: { sourceSha: candidateSha } }).frontend.state).toBe("desconocido");
  });

  it("sanitizes table delimiters and renders partial failures with explicit unknowns", () => {
    const result = report({
      frontend: { source: "repo|secret", sourceSha: "bad", observedAt: "2026-12-04T12:00:00Z", deployedAt: "2026-12-03T12:00:00Z" },
      functions: [{ name: "applyCredit", revision: "applycredit-00042-abc", traffic: [{ revision: "applycredit-00042-abc", percent: 100 }], observedAt: "2026-12-04T12:01:00Z", updatedAt: "2026-12-03T12:01:00Z" }],
      rules: { firestore: { releaseId: "fs-release", rulesetId: "fs-ruleset", observedAt: "2026-12-04T12:02:00Z", updatedAt: "2026-12-03T12:02:00Z" } },
    });
    const markdown = renderReleaseComponentReport(result);
    expect(markdown).toContain("Functions: failure");
    expect(markdown).toContain("Firestore Rules");
    expect(markdown).toContain("Firebase CLI + Cloud Run API");
    expect(markdown).toContain("Firebase Rules API");
    expect(markdown).toContain("Observado");
    expect(markdown).toContain("2026-12-04T12:01:00Z");
    expect(markdown).toContain("2026-12-03T12:01:00Z");
    expect(markdown).toContain("detén la confirmación");
    expect(markdown).toContain("desconocido");
    expect(markdown).not.toContain("repo|secret");
    expect(markdown).toContain("Un campo `desconocido` o estado «No verificado»");
  });
});
