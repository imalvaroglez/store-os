// Run from a trusted, isolated candidate checkout, with local dependencies.
import {
  readFileSync as read,
  writeFileSync as write,
  mkdirSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { execFileSync as run } from "node:child_process";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { preview, exercise } from "./preview.mjs";
import { contract } from "./check.mjs";
const require = createRequire(resolve("package.json"));
const { chromium } = require("playwright");
const { PNG } = require("./node_modules/playwright-core/lib/utilsBundle.js");
const [refs, out] = process.argv.slice(2).map((p) => resolve(p));
const sha = run("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
assert.equal(run("git", ["status", "--porcelain"], { encoding: "utf8" }), "");
mkdirSync(out);
const test = "src/features/close/Matrix.test.tsx";
write(
  test,
  read("src/features/close/MonthlyCloseScreen.test.tsx", "utf8") +
    read(new URL("cases.fixture", import.meta.url), "utf8"),
  { flag: "wx" },
);
try {
  run("node_modules/.bin/vitest", ["run", test, "-t", "matrix903"], {
    env: { ...process.env, MATRIX_DIR: out },
    stdio: "inherit",
  });
} finally {
  unlinkSync(test);
}
run("node_modules/.bin/vite", ["build"], { stdio: "inherit" });
const css = readdirSync("dist/assets")
  .filter((f) => f.endsWith(".css"))
  .map((f) => read("dist/assets/" + f, "utf8"))
  .filter(
    (s) =>
      s.includes("flow-guide") ||
      (s.includes("fonts.googleapis.com") && s.includes("serif-display")),
  )
  .join("\n")
  .replace(/@import"[^"]+"[^;]*;/g, "");
assert(css.includes("flow-guide") && css.includes("serif-display"));
const ids = {
  partial: 2,
  current: "vista",
  complete: "mixto",
  sealed: 1,
  loss: 4,
  empty: 5,
  error: 6,
};
const html = await preview(require, css);
write(out + "/preview.html", html);
const browser = await chromium.launch();
const rows = [];
try {
  for (const state of Object.keys(contract.states)) {
    for (const width of contract.widths)
      for (const theme of contract.themes) {
        const dark = theme === "Lujo";
        const key = [state, width, theme].join("-");
        const reference = key + "-reference.png",
          actual = key + ".png",
          diff = key + "-diff.png";
        const bytes = read(
          resolve(
            refs,
            "sankey-" +
              width +
              "-" +
              (dark ? "oscuro" : "claro") +
              "-" +
              ids[state] +
              ".png",
          ),
        );
        assert.equal(
          createHash("sha256").update(bytes).digest("hex"),
          contract.historicalReferences[[state, width, theme].join("/")],
          key,
        );
        write(out + "/" + reference, bytes);
        const a = PNG.sync.read(bytes);
        assert.equal(a.width, width);
        const page = await browser.newPage({
          hasTouch: width < 768,
          viewport: {
            width,
            height: width === 320 ? 640 : width === 390 ? 844 : 900,
          },
          offline: true,
        });
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        page.setDefaultTimeout(5000);
        const address =
          "http://127.0.0.1/preview.html?state=" + state + "&theme=" + theme;
        await page.route("**/*", (route) =>
          route.request().url() === address
            ? route.fulfill({ contentType: "text/html", body: html })
            : route.abort(),
        );
        await page.goto(address);
        if (["complete", "sealed"].includes(state))
          await page.getByRole("button", { name: "Mes anterior" }).click();
        const expected = {
          partial: "Sin determinar",
          current: "$6,750.00",
          complete: "$6,750.00",
          sealed: "Resultado sellado",
          loss: "−$5,250.00",
          empty: "Todavía no hay entregas",
          error: "Información no disponible",
        };
        await page
          .getByText(expected[state], { exact: false })
          .first()
          .waitFor();
        if (state !== "sealed") {
          const columns = await page.getByText("Cobros del mes", {exact:true}).evaluate(el => {
            const grid = el.closest(".grid");
            return getComputedStyle(grid).gridTemplateColumns.split(" ").length;
          });
          assert.equal(columns, width >= 1024 ? 2 : 1, key + " consultation layout");
          assert.equal(await page.getByRole("button", {name:"Revisar conciliación"}).count(),1,key+" membership");
        }
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth,
        );
        assert.equal(overflow, 0, key);
        assert.equal(
          await page
            .locator("body")
            .evaluate((el) => getComputedStyle(el).margin),
          "0px",
        );
        if (state === "partial") {
          const visible = await page
            .locator(".flow-guide")
            .evaluateAll(
              (paths) =>
                paths.filter(
                  (p) =>
                    p.getClientRects().length &&
                    getComputedStyle(p).strokeDasharray !== "none" &&
                    getComputedStyle(p).fill === "none",
                ).length,
            );
          assert.equal(visible, width < 768 ? 2 : 1, key);
        }
        const b = PNG.sync.read(
          await page.screenshot({
            path: out + "/" + actual,
            fullPage: true,
            animations: "disabled",
          }),
        );
        await exercise(page, state, width, out, key);
        assert.deepEqual(errors, []);
        await page.close();
        const delta = new PNG({
          width: Math.max(a.width, b.width),
          height: Math.max(a.height, b.height),
        });
        for (let y = 0; y < delta.height; y++)
          for (let x = 0; x < delta.width; x++) {
            const i = (y * delta.width + x) * 4;
            for (let c = 0; c < 3; c++)
              delta.data[i + c] = Math.abs(
                (a.data[(y * a.width + x) * 4 + c] ?? 0) -
                  (b.data[(y * b.width + x) * 4 + c] ?? 0),
              );
            delta.data[i + 3] = 255;
          }
        write(out + "/" + diff, PNG.sync.write(delta));
        rows.push({
          state,
          width,
          theme,
          reference,
          actual,
          diff,
          overflow,
          referenceHash: createHash("sha256").update(bytes).digest("hex"),
        });
      }
  }
} finally {
  await browser.close();
}
write(
  out + "/matrix.json",
  JSON.stringify({ sha, contract: contract.id, rows }, null, 2),
);
write(
  out + "/index.html",
  "<meta charset=utf-8><title>Olivia · " +
    sha +
    "</title><style>body{font:16px system-ui;background:#eee;padding:2vw}img{width:33%;vertical-align:top}</style><h1>Olivia · " +
    sha.slice(0, 8) +
    "</h1>Referencia histórica / Pantalla interactiva con datos sintéticos / Diferencia absoluta RGB. Sin dictamen." +
    rows
      .map(
        (r) =>
          "<h2>" +
          r.state +
          " · " +
          r.width +
          " · " +
          r.theme +
          " · desborde " +
          r.overflow +
          ' px</h2><p><a href="preview.html?state=' +
          r.state +
          "&theme=" +
          r.theme +
          '">Explorar simulación</a></p>' +
          [r.reference, r.actual, r.diff]
            .map(
              (f) =>
                '<a href="' + f + '"><img loading="lazy" src="' + f + '"></a>',
            )
            .join(""),
      )
      .join(""),
);
