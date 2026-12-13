import { onCall, HttpsError } from "firebase-functions/v2/https";
import { getFirestore } from "firebase-admin/firestore";
import { info, warn } from "firebase-functions/logger";
import { createHash } from "node:crypto";
import { defineBoolean } from "firebase-functions/params";
import { isDevelopmentDiagnosticsEnabled, sanitizeIncidentReport, sanitizeOperationalReport } from "./incidentDiagnosticsSchema.mjs";

const diagnosticsEnabled = defineBoolean("STORE_OS_DIAGNOSTICS_ENABLED", { default: false });

export const recordDevelopmentIncident = onCall(
  { region: "us-east1", maxInstances: 1, concurrency: 1, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    if (!isDevelopmentDiagnosticsEnabled(process.env.GCLOUD_PROJECT, diagnosticsEnabled.value())) {
      throw new HttpsError("failed-precondition", "Incident capture is disabled outside development.");
    }
    if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Sign in required.");
    let event;
    try {
      event = sanitizeIncidentReport(req.data);
    } catch {
      throw new HttpsError("invalid-argument", "Invalid incident report.");
    }
    let store;
    try {
      store = await getFirestore().collection("adminStores").doc(event.storeId).get();
    } catch {
      throw new HttpsError("unavailable", "Incident reporting is temporarily unavailable.");
    }
    const members = store.get("memberUids");
    if (!store.exists || (store.get("ownerUid") !== req.auth.uid && !(Array.isArray(members) && members.includes(req.auth.uid)))) {
      throw new HttpsError("permission-denied", "Store access required.");
    }
    const operatorId = createHash("sha256").update(req.auth.uid).digest("hex").slice(0, 24);
    warn("store_os_incident", { eventType: "store_os_incident", operatorId, ...event });
    return { recorded: true };
  },
);

export const recordDevelopmentOperationalEvents = onCall(
  { region: "us-east1", maxInstances: 1, concurrency: 1, retry: false, memory: "256MiB", timeoutSeconds: 30, minInstances: 0 },
  async (req) => {
    if (!isDevelopmentDiagnosticsEnabled(process.env.GCLOUD_PROJECT, diagnosticsEnabled.value())) throw new HttpsError("failed-precondition", "Operational capture is disabled outside development.");
    if (!req.auth?.uid) throw new HttpsError("unauthenticated", "Sign in required.");
    let report;
    try { report = sanitizeOperationalReport(req.data); }
    catch { throw new HttpsError("invalid-argument", "Invalid operational event batch."); }
    let store;
    try { store = await getFirestore().collection("adminStores").doc(report.storeId).get(); }
    catch { throw new HttpsError("unavailable", "Operational reporting is temporarily unavailable."); }
    const members = store.get("memberUids");
    if (!store.exists || (store.get("ownerUid") !== req.auth.uid && !(Array.isArray(members) && members.includes(req.auth.uid)))) throw new HttpsError("permission-denied", "Store access required.");
    const operatorId = createHash("sha256").update(req.auth.uid).digest("hex").slice(0, 24);
    for (const event of report.events) {
      info("store_os_operational_event", {
        eventType: "store_os_operational_event", schemaVersion: report.schemaVersion,
        storeId: report.storeId, operatorId, operation: report.operation, operationId: report.operationId,
        sessionId: report.sessionId, appVersion: report.appVersion, buildSha: report.buildSha,
        eventAt: new Date().toISOString(), ...event,
      });
    }
    return { recorded: report.events.length };
  },
);
