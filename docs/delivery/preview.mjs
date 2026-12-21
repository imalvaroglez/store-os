import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";

// Reuse the candidate's screen and deterministic setup. Refuse to silently
// drop fixtures if the test module layout changes.
// Every anchor the slices depend on, resolved once: a renamed fixture line
// fails loudly here instead of truncating the entry silently at indexOf -1.
export function fixtureAnchors(fixture) {
  const at = [" const past=", " mocks.activeStore.ownerUid=", " render("]
    .map((anchor) => {
      const index = fixture.indexOf(anchor);
      assert(index >= 0, anchor);
      return index;
    });
  return { past: at[0], ownerUid: at[1], render: at[2] };
}

export async function preview(load, css) {
  const dir = resolve("src/features/close");
  const t = readFileSync(dir + "/MonthlyCloseScreen.test.tsx", "utf8");
  const fixture = readFileSync(
    new URL("cases.fixture", import.meta.url),
    "utf8",
  );
  for (const anchor of [
    "const mocks =",
    "vi.mock(",
    "function currentMonthIso",
    'describe("MonthlyCloseScreen',
  ])
    assert(t.includes(anchor), anchor);
  const anchors = fixtureAnchors(fixture);
  const entry = `
import {useRoute} from '../../app/router'
import {PointsOfSaleScreen} from '../points/PointsOfSaleScreen'
import {createRoot} from 'react-dom/client'
import {ToastProvider} from '../../design-system'
import {MonthlyCloseScreen} from './MonthlyCloseScreen'
import {paper} from '../../design-system/theme/paper'
import {luxury} from '../../design-system/theme/luxury'
const originalURL=location.href
const params=new URLSearchParams(location.search)
const state=params.get('state')||'partial'
const theme=params.get('theme')==='Lujo'?luxury:paper
for(const [k,v] of Object.entries(theme.vars))document.documentElement.style.setProperty(k,v)
const vi={hoisted:f=>f(),fn(impl){const fn=(...args)=>impl(...args);Object.assign(fn,{mockReset:()=>fn,mockImplementation:x=>impl=x,mockReturnValue:x=>impl=()=>x,mockResolvedValue:x=>impl=async()=>x,mockRejectedValue:x=>impl=async()=>{throw x}});return fn}}
const beforeEach=f=>f()
${t.slice(t.indexOf("const mocks ="), t.indexOf("vi.mock("))}
window.fixture=mocks
${t.slice(t.indexOf("function currentMonthIso"), t.indexOf('describe("MonthlyCloseScreen'))}
${fixture.slice(anchors.ownerUid, anchors.render)}
Object.assign(mocks.state,{pointEntries:[],pointExhibitors:[],points:[{id:'point',storeId:'s1',name:'Mostrador',active:true,createdAt:date,updatedAt:date}]})
function Journey(){
  const route=useRoute()
  if(route.name==='admin' && route.params.pointId)
    return <PointsOfSaleScreen openPointId={route.params.pointId}/>
  if(location.href!==originalURL) throw new Error('Unexpected preview route')
  return <MonthlyCloseScreen/>
}
createRoot(document.getElementById('root')).render(<ToastProvider><Journey /></ToastProvider>)
`;

  const result = await load("esbuild").build({
    stdin: { contents: entry, loader: "tsx", resolveDir: dir },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
    jsx: "automatic",
    bundle: true,
    write: false,
    minify: true,
    outfile: "app.js",
    plugins: [
      {
        name: "offline",
        setup(b) {
          b.onLoad({ filter: /app\/StoreProvider\.tsx$/ }, () => ({
            contents:
              'export function useStore(){const m=window.fixture;return {state:m.state,activeStore:m.activeStore,stateStatus:"ready",draftOwnerId:m.draftOwnerId}}',
          }));
          b.onLoad({ filter: /app\/firebase\/firestoreData\.ts$/ }, () => ({
            contents: "export class PointCommissionRefusal extends Error {} export class PointTierRefusal extends Error {} export async function loadClosesForStore(){return []} " + [...t.matchAll(/^  (\w+): vi.fn/gm)]
              .map(
                ([, key]) =>
                  "export function " +
                  key +
                  "(...args){" +
                  (/^(save|adopt|authorize|confirm)/.test(key)
                    ? 'throw Error("read only")'
                    : "return window.fixture." + key + "(...args)") +
                  "}",
              )
              .join("\n"),
          }));
        },
      },
    ],
  });

  assert.equal(result.warnings.length, 0);
  return (
    '<meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="connect-src ' +
    String.fromCharCode(39) +
    "none" +
    String.fromCharCode(39) +
    '"><meta name=viewport content="width=device-width,initial-scale=1"><title>Olivia · Simulación local</title><style>' +
    css +
    '</style><div id="root"></div><script>' +
    result.outputFiles.find((f) => f.path.endsWith(".js")).text +
    "</script>"
  );
}

export function checkGross(text) {
  assert.match(text, /^Venta bruta\s*\n\s*\$4,000\.00\s*$/im);
}
export function checkReturn(original, current) {
  assert.equal(current, original);
}

export async function exercise(page, state, width, out, key) {
  const activate = (locator) =>
    width < 768 ? locator.tap() : locator.press("Enter");
  const original = page.url();
  const before = await page.locator("header").first().innerText();
  const sheet = page.getByRole("dialog");
  const close = async () => {
    if (width < 768)
      await sheet.getByRole("button", { name: "Cerrar", exact: true }).tap();
    else await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "hidden" });
  };
  if (["partial", "current", "complete"].includes(state)) {
    await activate(page.locator("button.flow-sales"));
    await sheet.getByText("$15,000.00", { exact: false }).first().waitFor();
    await close();
  }
  if (state === "partial") {
    const cuts = page.getByRole("button", { name: "Ver cortes", exact: true });
    await activate(cuts);
    const reason = await sheet.innerText();
    assert.match(reason, /sin costo conocido/);
    assert.doesNotMatch(reason, /periodo por determinar/);
    await sheet.evaluate(async el => {
      await Promise.all(el.getAnimations({subtree:true}).filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished))
    });
    const link = sheet.getByRole("button", {name:"Ver corte",exact:true});
    await link.scrollIntoViewIfNeeded();
    const bounds = await link.boundingBox();
    assert(bounds && bounds.y>=0 && bounds.y+bounds.height<=page.viewportSize().height);
    await page.screenshot({ animations:"disabled", path: out + "/origin-" + key + ".png" });
    await activate(
      sheet.getByRole("button", { name: "Ver corte", exact: true }),
    );
    const url = new URL(page.url());
    assert.equal(url.pathname, "/ventas/puntos/point");
    assert.equal(url.searchParams.get("corte"), "cut");
    await sheet.getByText("Detalle del corte", {exact:true}).waitFor();
    assert.equal(await page.locator(".financial-flow").count(), 0);
    checkGross(await sheet.innerText());
    assert.match(await sheet.innerText(), /Costo pendiente/);

    await page.screenshot({animations:"disabled",path:out + "/cut-" + key + ".png"});
    await page.goBack();
    checkReturn(original, page.url());
    await sheet.waitFor({state:"hidden"});
    await page.locator(".flow-result").getByText("Sin determinar").waitFor();
    await page.locator(".flow-sales").getByText("$15,000.00",{exact:true}).waitFor();
  }
  assert.equal(await page.locator("header").first().innerText(), before);
}
