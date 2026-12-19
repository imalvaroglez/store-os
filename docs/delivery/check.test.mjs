import {test} from 'node:test'
import assert from 'node:assert/strict'
import {check,contract} from './check.mjs'
const sha='a'.repeat(40)
function sample(){
  const rows=[]
  for (const state of Object.keys(contract.states))
    for (const width of contract.widths)
      for (const theme of contract.themes) rows.push({state,width,theme,
        referenceHash:contract.historicalReferences[[state,width,theme].join('/')],decision:state==='partial'?contract.partialDecision:contract.decision,structure:true,visual:true,task:true,finance:true,
        reference:'ref.png',actual:rows.length+'.png',diff:'diff.png'})
  return {sha,contract:contract.id,rows}
}
const run=r=>check(sha,r,p=>{assert.ok(p);return p})
test('full synthetic coverage',()=>assert.equal(run(sample()),42))
for (const [name,mutate] of Object.entries({
  substitute:r=>r.rows[0].referenceHash='a'.repeat(64),
  authorDecision:r=>r.rows[0].decision='https://example.invalid/',
  missingPartial:r=>r.rows=r.rows.filter(x=>x.state!=='partial'),
  duplicate:r=>r.rows[0]=r.rows[1],
  stale:r=>r.sha='b'.repeat(40),
  changedContract:r=>r.contract='old',
  stackedBar:r=>r.rows[0].structure=false,
  inventedMargin:r=>r.rows[0].finance=false,
  noDecision:r=>r.rows[0].decision='',
  noDiff:r=>delete r.rows[0].diff,
  reused:r=>r.rows[0].actual=r.rows[1].actual,
  rejected:r=>r.rows[0].visual=false,
  brokenTask:r=>r.rows[0].task=false
})) test(name,()=>{const r=sample();mutate(r);assert.throws(()=>run(r))})
