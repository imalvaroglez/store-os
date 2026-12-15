import test from "node:test";
import assert from "node:assert/strict";
import { collectDeploymentPermissionEvidence, collectProjectPermissionEvidence } from "./firebase-deploy-iam.mjs";
import { REQUIRED_DEPLOYER_PERMISSIONS } from "./preflight-cloud-functions-core.mjs";

const project = "store-os-f7cf8";
const accounts = ["runtime@store-os-f7cf8.iam.gserviceaccount.com", "builder@store-os-f7cf8.iam.gserviceaccount.com"];

test("deployment permission collector uses the deploy token for project and service-account checks without retaining it", async () => {
  const calls = [];
  const evidence = await collectDeploymentPermissionEvidence({
    project, refreshToken: "secret-refresh-token", serviceAccounts: accounts,
    getAccessToken: async (token) => { assert.equal(token, "secret-refresh-token"); return "short-lived-access-token"; },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) });
      const permissions = String(url).includes("serviceAccounts/")
        ? ["iam.serviceAccounts.actAs"] : REQUIRED_DEPLOYER_PERMISSIONS;
      return { ok: true, json: async () => ({ permissions }) };
    },
  });
  assert.equal(evidence.status, "verified");
  assert.equal(evidence.principal, "firebase-deploy-token");
  assert.deepEqual(evidence.projectPermissions, REQUIRED_DEPLOYER_PERMISSIONS);
  assert.deepEqual(evidence.serviceAccountActAs.map((entry) => entry.actAs), [true, true]);
  assert.equal(JSON.stringify(evidence).includes("secret-refresh-token"), false);
  assert.equal(JSON.stringify(evidence).includes("short-lived-access-token"), false);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.auth === "Bearer short-lived-access-token"));
  assert.equal(calls[0].body.permissions.length, REQUIRED_DEPLOYER_PERMISSIONS.length);
});

test("deployment permission collector fails closed on inaccessible or malformed IAM responses", async () => {
  const inaccessible = await collectDeploymentPermissionEvidence({
    project, refreshToken: "refresh", serviceAccounts: accounts,
    getAccessToken: async () => "token",
    fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({ error: { message: "sensitive detail" } }) }),
  });
  assert.equal(inaccessible.status, "inaccessible");
  assert.equal(JSON.stringify(inaccessible).includes("sensitive detail"), false);

  const malformed = await collectDeploymentPermissionEvidence({
    project, refreshToken: "refresh", serviceAccounts: accounts,
    getAccessToken: async () => "token",
    fetchImpl: async () => ({ ok: true, json: async () => ({ unexpected: true }) }),
  });
  assert.equal(malformed.status, "inaccessible");
  assert.deepEqual(malformed.projectPermissions, []);
});

test("deployment permission collector fails closed when Firebase token exchange fails", async () => {
  const evidence = await collectDeploymentPermissionEvidence({
    project, refreshToken: "secret", serviceAccounts: accounts,
    getAccessToken: async () => { throw new Error("secret-bearing auth detail"); },
    fetchImpl: async () => { throw new Error("must not call IAM"); },
  });
  assert.equal(evidence.status, "inaccessible");
  assert.equal(JSON.stringify(evidence).includes("secret-bearing"), false);
});

test("#683 project-level actor evidence reports effective permissions before any gcloud dependency", async () => {
  const fetchOk = async () => ({ ok: true, json: async () => ({ permissions: [...REQUIRED_DEPLOYER_PERMISSIONS] }) });
  const full = await collectProjectPermissionEvidence({ project: "store-os-f7cf8", refreshToken: "rt", getAccessToken: async () => "at", fetchImpl: fetchOk });
  assert.equal(full.status, "verified");
  assert.deepEqual(full.permissions, [...REQUIRED_DEPLOYER_PERMISSIONS]);

  const partial = await collectProjectPermissionEvidence({
    project: "store-os-f7cf8", refreshToken: "rt", getAccessToken: async () => "at",
    fetchImpl: async () => ({ ok: true, json: async () => ({ permissions: [REQUIRED_DEPLOYER_PERMISSIONS[0]] }) }),
  });
  assert.equal(partial.status, "verified");
  assert.equal(partial.permissions.length, 1);

  const inaccessible = await collectProjectPermissionEvidence({ project: "store-os-f7cf8", refreshToken: "rt", getAccessToken: async () => { throw new Error("no"); }, fetchImpl: fetchOk });
  assert.equal(inaccessible.status, "inaccessible");
  assert.deepEqual(inaccessible.permissions, []);
});
