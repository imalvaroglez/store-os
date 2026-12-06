import { describe, expect, it } from "vitest";
import { auditProject, isIncomplete } from "./audit-cloud-functions.mjs";
import { AUDIT_STATUSES, compareEffectiveReports, sanitizeIamPolicy } from "./audit-cloud-functions-core.mjs";
import contract from "./functions-contract.json" with { type: "json" };

describe("auditoría de permisos de Cloud Functions", () => {
  it("detecta principales distintos sin exponer sus identidades", () => {
    const dev = sanitizeIamPolicy({ bindings: [{ role: "roles/run.invoker", members: ["user:ana@example.com"] }] });
    const production = sanitizeIamPolicy({ bindings: [{ role: "roles/run.invoker", members: ["user:bea@example.com"] }] });

    expect(JSON.stringify(dev)).not.toContain("ana@example.com");
    expect(JSON.stringify(production)).not.toContain("bea@example.com");
    const comparison = compareEffectiveReports(
      { functions: { f: { invoker: { observed: dev } } } },
      { functions: { f: { invoker: { observed: production } } } },
      ["f"],
    );
    expect(comparison[0].fields.iamBindings.status).toBe(AUDIT_STATUSES.DIVERGENT);
  });

  it("conserva inaccesibilidad cuando también hay una divergencia efectiva", () => {
    const read = (args) => {
      if (args[0] === "functions") {
        return {
          status: AUDIT_STATUSES.VERIFIED,
          value: [{
            name: `projects/store-os-dev/locations/us-central1/functions/${contract.callables[0]}`,
            environment: "GEN_2",
            serviceConfig: { service: `projects/p/locations/us-central1/services/${contract.callables[0]}`, availableMemory: "1GiB" },
            buildConfig: { runtime: "nodejs22" },
          }],
        };
      }
      return { status: AUDIT_STATUSES.INACCESSIBLE, reason: "synthetic permission denial" };
    };

    const report = auditProject("store-os-dev", read);
    expect(report.functions[contract.callables[0]].effective.status).toBe(AUDIT_STATUSES.DIVERGENT);
    expect(report.functions[contract.callables[0]].status).toBe(AUDIT_STATUSES.INACCESSIBLE);
    expect(report.status).toBe(AUDIT_STATUSES.INACCESSIBLE);
    expect(isIncomplete(report)).toBe(true);
  });
});
