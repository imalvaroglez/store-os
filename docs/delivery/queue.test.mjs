import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execute} from './queue.mjs'

const job={pr:42,sha:'a'.repeat(40),base:'b'.repeat(40),contract:'case-v1',role:'code'}
function setup(t){
  const root=mkdtempSync(join(tmpdir(),'delivery-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  return {root,check:async()=>true,run:async j=>({sha:j.sha,role:j.role,status:'clear',findings:[],evidence:'test evidence for this candidate'})}
}
test('cache is bound to base, contract, role and SHA and respects holds',async t=>{
  let n=0
  const opts=setup(t),run=opts.run
  opts.run=j=>{n++;return run(j)}
  for(const change of [{},{},{base:'c'.repeat(40)},{contract:'case-v2'},{role:'finance'},{sha:'d'.repeat(40)}])
    await execute({...job,...change},opts)
  assert.equal(n,5)
  await assert.rejects(execute(job,{...opts,check:()=>false}),/held/)
})
test('overlap cannot duplicate inference, even during a base change',async t=>{
  const opts=setup(t)
  await execute(job,{...opts,run:async j=>{
    await assert.rejects(execute({...j,base:'c'.repeat(40)},opts),/EEXIST/)
    return opts.run(j)
  }})
})
test('interrupted output can be recovered after revalidation without inference',async t=>{
  const opts=setup(t)
  let checks=0
  await assert.rejects(execute(job,{...opts,check:()=>++checks===1}),/held/)
  assert.equal((await execute(job,{...opts,run:()=>assert.fail()})).status,'clear')
})
test('reject unsafe paths and quarantine invalid or uncertain responses',async t=>{
  const opts=setup(t)
  await assert.rejects(execute({...job,contract:'../x'},opts),/identity/)
  await assert.rejects(execute(job,{...opts,run:()=>({})}),/Invalid/)
  await assert.rejects(execute(job,opts),/uncertain/)
})

test('trusted manifest routes arbitrary candidate and invalidates cached evidence on changed acceptance',async t=>{
  const {review}=await import('./review.mjs')
  const opts=setup(t)
  let calls=0
  const spec={pr:42,role:'code',acceptance:{id:'case-v1',scope:'sample',risk:'F1',states:{ok:'visible'}}}
  const inspect=()=>job
  const ask=j=>{calls++;return opts.run(j)}
  const {pin}=await review(spec,{root:opts.root,inspect})
  assert.equal(calls,0)
  await review(spec,{...opts,inspect,ask,pin})
  await review(spec,{...opts,inspect,ask,pin})
  spec.acceptance.scope='other'
  const next=await review(spec,{...opts,inspect})
  await review(spec,{...opts,inspect,ask,pin:next.pin})
  assert.equal(calls,2)
})

test('deny uninspected patches, base changes and parallel pilot adapter',async t=>{
  const {review}=await import('./review.mjs')
  const opts=setup(t)
  const spec={pr:42,role:'code',acceptance:{id:'v1',scope:'sample',risk:'F1',states:{ok:'visible'}}}
  const inspect=()=>({...job,patches:['first']})
  const plan=await review(spec,{...opts,inspect})
  for(const change of [{patches:['other']},{base:'f'.repeat(40)},{sha:'d'.repeat(40)}]){
    await assert.rejects(review(spec,{...opts,inspect:()=>({...inspect(),...change}),ask:opts.run,pin:plan.pin}),/inspection/)
  }
  await assert.rejects(review({...spec,pr:904},{...opts,inspect,ask:opts.run}),/pilot/)
})

test('reinspection of different patch bytes cannot reuse an earlier report',async t=>{
  const {review}=await import('./review.mjs')
  const opts=setup(t)
  const spec={pr:42,role:'code',acceptance:{id:'case-v1',scope:'sample',risk:'F1',states:{ok:'visible'}}}
  let calls=0
  for(const patch of ['first','other']){
    const inspect=()=>({...job,patches:[patch]})
    const {pin}=await review(spec,{...opts,inspect})
    await review(spec,{...opts,inspect,pin,ask:j=>{calls++;return opts.run(j)}})
  }
  assert.equal(calls,2)
})
