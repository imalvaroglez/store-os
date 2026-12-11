import { REQUIRED_DEPLOYER_PERMISSIONS } from "./preflight-cloud-functions-core.mjs";

const validProject = (value) => typeof value === "string" && /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(value);
const validServiceAccount = (value) => typeof value === "string"
  && /^[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9.-]+\.iam|cloudbuild|developer)\.gserviceaccount\.com$/.test(value);

async function queryPermissions({ fetchImpl, accessToken, url, permissions }) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ permissions }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response?.ok) throw new Error("iam-permission-query-failed");
  const payload = await response.json();
  if (!Array.isArray(payload?.permissions) || payload.permissions.some((permission) => typeof permission !== "string")) {
    throw new Error("iam-permission-response-invalid");
  }
  return payload.permissions;
}

/** Calls only IAM testIamPermissions; never returns or logs either credential. */
export async function collectDeploymentPermissionEvidence({
  project,
  refreshToken,
  serviceAccounts,
  getAccessToken,
  fetchImpl = fetch,
}) {
  const unavailable = (serviceAccountActAs = []) => ({
    project,
    principal: "firebase-deploy-token",
    status: "inaccessible",
    projectPermissions: [],
    serviceAccountActAs,
  });
  if (!validProject(project) || typeof refreshToken !== "string" || !refreshToken
    || typeof getAccessToken !== "function" || !Array.isArray(serviceAccounts) || serviceAccounts.length === 0
    || serviceAccounts.some((account) => !validServiceAccount(account))) return unavailable();

  let accessToken;
  let projectPermissions;
  try {
    accessToken = await getAccessToken(refreshToken);
    if (typeof accessToken !== "string" || !accessToken) return unavailable();
    projectPermissions = await queryPermissions({
      fetchImpl, accessToken,
      url: `https://cloudresourcemanager.googleapis.com/v1/projects/${project}:testIamPermissions`,
      permissions: REQUIRED_DEPLOYER_PERMISSIONS,
    });
  } catch {
    return unavailable();
  }

  const serviceAccountActAs = [];
  for (const serviceAccount of [...new Set(serviceAccounts)].sort()) {
    const accountDomain = serviceAccount.split("@")[1];
    const accountProject = accountDomain.endsWith(".iam.gserviceaccount.com")
      ? accountDomain.slice(0, -".iam.gserviceaccount.com".length) : project;
    try {
      const permissions = await queryPermissions({
        fetchImpl, accessToken,
        url: `https://iam.googleapis.com/v1/projects/${accountProject}/serviceAccounts/${encodeURIComponent(serviceAccount)}:testIamPermissions`,
        permissions: ["iam.serviceAccounts.actAs"],
      });
      serviceAccountActAs.push({
        serviceAccount,
        status: "verified",
        actAs: permissions.includes("iam.serviceAccounts.actAs"),
      });
    } catch {
      serviceAccountActAs.push({ serviceAccount, status: "inaccessible", actAs: false });
    }
  }
  return {
    project,
    principal: "firebase-deploy-token",
    status: serviceAccountActAs.every((entry) => entry.status === "verified") ? "verified" : "inaccessible",
    projectPermissions,
    serviceAccountActAs,
  };
}
