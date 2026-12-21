import { readFileSync } from "node:fs";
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

  it("trata los callables de diagnóstico ausentes en dev como apagados y opcionales", () => {
    const report = auditProject("store-os-dev", (args) => ({
      status: AUDIT_STATUSES.VERIFIED,
      value: args[0] === "functions" ? [] : {},
    }));
    expect(report.functions.recordDevelopmentIncident.status).toBe("disabled");
    expect(report.functions.recordDevelopmentOperationalEvents.status).toBe("disabled");
  });

  it("verifica la concurrencia y capacidad reducidas si el callable opcional está desplegado", () => {
    const names = contract.developmentCallables;
    const report = auditProject("store-os-dev", (args) => {
      if (args[0] === "functions") return {
        status: AUDIT_STATUSES.VERIFIED,
        value: names.map((name) => ({
          name: `projects/store-os-dev/locations/us-east1/functions/${name}`,
          environment: "GEN_2",
          serviceConfig: {
            service: `projects/p/locations/us-east1/services/${name}`,
            availableMemory: "256Mi", timeoutSeconds: 30, minInstanceCount: 0,
            maxInstanceCount: 1, maxInstanceRequestConcurrency: 1, ingressSettings: "ALLOW_ALL",
            serviceAccountEmail: "runtime@store-os-dev.iam.gserviceaccount.com",
          },
          buildConfig: { runtime: "nodejs22", serviceAccount: "builder@store-os-dev.iam.gserviceaccount.com" },
        })),
      };
      return { status: AUDIT_STATUSES.VERIFIED, value: { bindings: [{ role: "roles/run.invoker", members: ["allUsers"] }] } };
    });
    expect(report.functions.recordDevelopmentOperationalEvents.status).toBe(AUDIT_STATUSES.VERIFIED);
    expect(report.functions.recordDevelopmentOperationalEvents.effective.fields.maxInstances.status).toBe(AUDIT_STATUSES.VERIFIED);
    expect(report.functions.recordDevelopmentOperationalEvents.effective.fields.concurrency.status).toBe(AUDIT_STATUSES.VERIFIED);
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

  it("#683 declara las dos functions de desarrollo presentes en produccion como diferencia conocida", () => {
    const contractOnDisk = JSON.parse(readFileSync(new URL("./functions-contract.json", import.meta.url), "utf8"));
    const exceptions = contractOnDisk.environmentExceptions.filter(
      (entry) => entry.project === "store-os-f7cf8" && contractOnDisk.developmentCallables.includes(entry.name),
    );
    expect(exceptions).toHaveLength(2);
    for (const entry of exceptions) expect(entry.reason.length).toBeGreaterThan(20);

    const report = auditProject("store-os-f7cf8", (args) => ({
      status: AUDIT_STATUSES.VERIFIED,
      value: args[0] === "functions"
        ? exceptions.map((entry) => ({ name: `projects/store-os-f7cf8/locations/us-east1/functions/${entry.name}` }))
        : [],
    }));
    expect(report.outsideContract).toHaveLength(2);
    for (const finding of report.outsideContract) {
      expect(finding.status).toBe("known-environment-difference");
    }
  });
});
