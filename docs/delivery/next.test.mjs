import test from 'node:test'
import assert from 'node:assert/strict'
import {route, inventory} from './next.mjs'

const pr={number:904,head:{sha:'a'.repeat(40)},base:{sha:'b'.repeat(40)},mergeable:true,mergeable_state:'clean',draft:false}
const checks=[{name:'ci-required',conclusion:'success',head_sha:pr.head.sha,app:{slug:'github-actions'}}]
test('green CI never grants acceptance',()=>assert.equal(route(pr,checks),'verify-independent-evidence'))
for(const [key,change,want] of [
  ['conflict',{mergeable:false},'resolve-conflict'],
  ['unknown',{mergeable:null},'verify-mergeability'],
  ['draft',{number:10,draft:true},'check-hold-and-readiness'],
  ['clean',{number:10},'verify-independent-evidence'],
  ['protected',{mergeable_state:'blocked'},'inspect-protection']
]) test(key,()=>assert.equal(route({...pr,...change},checks),want))
for(const [key,changes] of Object.entries({old:{head_sha:'b'.repeat(40)},failed:{conclusion:'failure'},pending:{conclusion:null},foreign:{app:{slug:'other'}}}))
  test(key,()=>assert.equal(route(pr,[{...checks[0],...changes}]),'inspect-ci'))
test('invalid status stays visible and other work continues',()=>{
 const result=inventory([{number:1,labels:[]},{number:2,labels:[{name:'status:testing'}]}],[],{issues:{testing:[2]},openPRs:[]})
 assert.deepEqual(result.issues.map(i=>i.action),['repair-status','evaluate'])
})

test('resume procedure uses current route',async()=>{
 const {readFileSync}=await import('node:fs')
 const guide=readFileSync(new URL('./README.md',import.meta.url),'utf8')
 assert.ok(guide.includes('`'+route(pr,checks)+'`'))
 assert.ok(!guide.includes('compare-903'))
})
