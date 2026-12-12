import { LOOPBACK_CHROMIUM_ARGS } from "./scripts/firebase-emulator-policy.mjs";
import { defineConfig } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

if (process.env.VITE_FIREBASE_EMULATOR !== "true") {
  throw new Error(
    "E2E requires VITE_FIREBASE_EMULATOR=true and a local Firebase Emulator Suite; refusing real-project fallback."
  );
}

const assetDir = path.resolve("dist/assets");
let emulatorBundleFound = false;
try {
  emulatorBundleFound = readdirSync(assetDir)
    .filter((file) => file.endsWith(".js"))
    .some((file) => {
      const bundle = readFileSync(path.join(assetDir, file), "utf8");
      return bundle.includes("connectFirestoreEmulator") && bundle.includes("127.0.0.1:8080");
    });
} catch {
  // A missing build is not a reason to fall back to a Firebase project.
}
if (!emulatorBundleFound) {
  throw new Error(
    "E2E requires an emulator-enabled dist build; rebuild with VITE_FIREBASE_EMULATOR=true and emulator-only Firebase values."
  );
}

// Fast build smoke + runtime telemetry-egress gate: boots a production-mode
// bundle (DEV=false) connected only to the local Firebase Emulator and
// verifies the app boots to the AuthScreen when
// signed out, and that no request hits a forbidden telemetry route/host. The
// full frontend suite (smoke + responsive + theme) runs against the Firebase
// emulator via `npm run e2e:firebase` (see playwright.firebase.config.ts).
export default defineConfig({
  testDir: "./e2e",
  // build-smoke boots the app; telemetry-egress watches runtime egress on the
  // Olivia storefront (no auth/Firestore needed). Both run against the prod build.
  testMatch: /(^|\/)(build-smoke|telemetry-egress|cart-iconic|public-entry-tokens)\.spec\.ts$/,
  // The emulator-only specs are excluded; they run via playwright.firebase.config.ts.
  testIgnore: /(^|\/)(firebase|public-catalog|smoke|responsive|theme)\.spec\.ts$/,
  timeout: 30_000,
  retries: 0,
  use: {
    launchOptions: { args: LOOPBACK_CHROMIUM_ARGS },
    baseURL: "http://localhost:4319",
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  },
  webServer: {
    command: "npm run preview -- --port 4319 --strictPort",
    port: 4319,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
