// Standalone Firebase Functions source, deliberately absent from firebase.json.
// No admin SDK initialization, IAM data role or application endpoint.
import { onRequest } from "firebase-functions/v2/https";
import mcp, { Budget } from "./mcp.mjs";
const budget = new Budget();
export const oliviaCatalog = onRequest(
  {
    region: "us-central1",
    minInstances: 0,
    maxInstances: 1,
    concurrency: 1,
    timeoutSeconds: 30,
    // Never inherit the default compute identity. Provision separately before release.
    serviceAccount: "olivia-mcp-reader@store-os-f7cf8.iam.gserviceaccount.com",
  },
  async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const {
      OLIVIA_RESOURCE: RESOURCE,
      OLIVIA_ISSUER: ISSUER,
      OLIVIA_SUBJECT: SUBJECT,
      OLIVIA_CLIENT_ID: CLIENT_ID,
      OLIVIA_NOT_BEFORE: NOT_BEFORE,
      OLIVIA_ENABLED: ENABLED,
    } = process.env;
    if (
      process.env.FUNCTIONS_EMULATOR ||
      process.env.GCLOUD_PROJECT !== "store-os-f7cf8" ||
      ENABLED !== "true" ||
      !RESOURCE
    ) {
      res.status(403).end();
      return;
    }
    try {
      const origin = new URL(RESOURCE).origin;
      if (
        req.hostname !== new URL(RESOURCE).hostname ||
        ![
          "/mcp",
          "/.well-known/oauth-protected-resource",
          "/.well-known/oauth-protected-resource/mcp",
        ].includes(req.originalUrl)
      ) {
        res.status(404).end();
        return;
      }
      if (req.rawBody?.length > 8192) {
        res.status(413).end();
        return;
      }
      const request = new Request(origin + req.originalUrl, {
        method: req.method,
        headers: req.headers,
        body: req.method === "POST" ? req.rawBody : undefined,
      });
      const response = await mcp.fetch(request, {
        RESOURCE,
        ISSUER,
        SUBJECT,
        CLIENT_ID,
        NOT_BEFORE,
        ENABLED,
        BUDGET: budget,
      });
      response.headers.forEach((v, k) => res.set(k, v));
      res.status(response.status).end(await response.text());
    } catch {
      res.status(503).end();
    }
  },
);
