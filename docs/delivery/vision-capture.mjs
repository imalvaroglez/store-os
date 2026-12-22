// #903/#880 (PO 21-dic) — evidence capture for the corrected close vision.
// Serves the REAL built app via `npm run preview` (port 4319) with the
// synthetic fixtures from cases.fixture (fixtureA/fixtureB of the mandate),
// then drives it with Playwright: 320/390/1280 × Paper/Lujo captures plus
// navigation evidence (desglose, origen del corte, conciliación bajo demanda,
// recarga). No Firebase project is contacted (offline CSP, local mocks only).
//
// Usage: node docs/delivery/vision-capture.mjs <outputDir>
import { execFileSync as run, spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { preview, exercise } from "./preview.mjs";

const require = createRequire(resolve("package.json"));
const { chromium } = require("playwright");
const out = resolve(process.argv[2] ?? "../../evidencia");
mkdirSync(out, { recursive: true });

// 1) Self-contained preview page from the CURRENT working tree (fixtures in
//    cases.fixture ride along; the app bundle is the real MonthlyCloseScreen).
const css = readdirSync("dist/assets")
  .filter((f) => f.endsWith(".css"))
  .map((f) => readFileSync("dist/assets/" + f, "utf8"))
  .filter((s) => s.includes("flow-guide") || s.includes("serif-display"))
  .join("\n")
  .replace(/@import"[^"]+"[^;]*;/g, "");
assert(css.includes("flow-guide") && css.includes("serif-display"));
const html = await preview(require, css);
writeFileSync("dist/preview-close.html", html);

// 2) Serve the built app with the project's own preview server.
const server = spawn("npm", ["run", "preview"], { stdio: "ignore", detached: false });
const base = "http://localhost:4319/preview-close.html";
async function ready() {
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(base);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error("preview server never came up on 4319");
}

const widths = [320, 390, 1280];
const themes = ["Paper", "Lujo"];
const states = ["fixtureA", "fixtureB", "partial", "current"];
const browser = await chromium.launch();
try {
  await ready();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  // Every navigation starts at its OWN state's month (the screen persists the
  // reviewed offset in sessionStorage; evidence must not inherit it).
  await context.addInitScript(() => {
    try { sessionStorage.removeItem("store-os.close.monthOffset"); } catch {}
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  for (const state of states) {
    for (const width of widths) {
      for (const theme of themes) {
        await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
        await page.goto(`${base}?state=${state}&theme=${theme}`);
        if (state === "fixtureA") await page.getByRole("button", { name: "Mes anterior" }).click();
        await page.locator(".financial-flow").waitFor();
        // Let fonts/animations settle before the shot.
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(250);
        await page.screenshot({ path: `${out}/${state}-${width}-${theme}.png`, fullPage: true });
        assert.equal(await page.locator(".financial-flow").count(), 1, `${state} flow present`);
      }
    }
  }
  // Navigation evidence (fixtureA concluded + fixtureB running): desglose and
  // return, corte origin and return, conciliación on demand, reload.
  for (const [state, width] of [["fixtureA", 1280], ["fixtureB", 390]]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
    await page.goto(`${base}?state=${state}&theme=Paper`);
    if (state === "fixtureA") await page.getByRole("button", { name: "Mes anterior" }).click();
    await page.locator(".financial-flow").waitFor();
    const before = await page.locator("header strong").first().innerText();
    await page.locator("button.flow-sales").click();
    await page.getByRole("dialog").waitFor();
    await page.screenshot({ path: `${out}/${state}-${width}-desglose.png`, fullPage: true });
    await page.keyboard.press("Escape");
    await page.locator(".financial-flow").waitFor();
    assert.equal(await page.locator("header strong").first().innerText(), before, "same month after desglose");
    // Conciliación is ON DEMAND: the form only appears under the explicit action.
    await page.getByRole("button", { name: "Revisar conciliación" }).click();
    await page.getByLabel(/Observado \(efectivo\)/).waitFor();
    await page.screenshot({ path: `${out}/${state}-${width}-conciliacion.png`, fullPage: true });
    await page.getByRole("button", { name: "Ocultar captura" }).click();
    // Reload keeps the consultation state (session-scoped month: the running
    // month is the default entry, by design).
    if (state === "fixtureB") {
      await page.reload();
      await page.locator(".financial-flow").waitFor();
      await page.screenshot({ path: `${out}/${state}-${width}-recarga.png`, fullPage: true });
    }
  }
  // Corte origin round trip on the partial state (exercise() asserts return,
  // cut detail and the exact "Costo pendiente" evidence).
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${base}?state=partial&theme=Paper`);
  await page.locator(".financial-flow").waitFor();
  await exercise(page, "partial", 1280, out, "partial-1280-Paper");
  await page.screenshot({ path: `${out}/partial-1280-Paper-retorno.png`, fullPage: true });
  assert.deepEqual(errors, [], "no page errors during capture");
  writeFileSync(`${out}/manifest.json`, JSON.stringify({
    generatedAt: new Date().toISOString(),
    sha: run("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    states, widths, themes,
    note: "Fixtures sintéticos #903 (PO 21-dic): fixtureA 27000/13000/2500 (margen 14000, residual 11500, 1 partida de impacto desconocido); fixtureB 16000/7200/1200 (margen parcial 8800, residual 7600). Sin datos reales.",
  }, null, 2));
  console.log("evidence written to " + out);
} finally {
  await browser.close().catch(() => {});
  server.kill("SIGTERM");
}
