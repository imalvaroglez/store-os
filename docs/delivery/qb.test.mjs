import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {dispatch,provider,snapshot,validate} from './qb.mjs'

const sha='a'.repeat(40),base='b'.repeat(40),job={sha,base}
const pr={number:904,head:{sha,repo:{full_name:'imalvaroglez/store-os'}},base:{ref:'main',sha:base},
  changed_files:1,state:'open',mergeable:true,mergeable_state:'clean',draft:false}
const checks=['build-test','rules-and-e2e','ci-required'].map(name=>({name,head_sha:sha,app:{slug:'github-actions'},conclusion:'success'}))
const row={filename:'src/lib/closeQueues.ts',patch:'+example',changes:1,status:'modified'}
const api=(change={},rows=[row],ci=checks)=>p=>{
  if(p.startsWith('issues/'))return {state:'open',labels:[{name:'status:testing'}]}
  if(p.startsWith('commits/'))return {total_count:ci.length,check_runs:ci}
  return p==='pulls/904'?{...pr,...change}:rows
}
const reply=(j,role)=>JSON.stringify({subtype:'success',result:JSON.stringify({sha:j.sha,role,
  status:'insufficient',evidence:'No interactive verification.',findings:[]})})
test('matching CI and scoped diff',()=>assert.equal(snapshot(api()).sha,sha))
test('no draft or hold',()=>{
  for(const p of [{draft:true},{labels:[{name:'hold'}]}])assert.ok(snapshot(api(p)).wait)
})
test('missing product CI blocks',()=>assert.ok(snapshot(api({},[row],checks.slice(1))).wait))
test('fork blocked',()=>assert.throws(()=>snapshot(api({head:{sha,repo:{full_name:'other'}}}))))
for(const change of [{filename:'.env'},{changes:2},{patch:'+secret="fake-example"'}])
  test('reject diff '+Object.keys(change)[0],()=>assert.throws(()=>snapshot(api({},[{...row,...change}]))))
test('only explicit GLM route and no inherited API key',()=>{
  const env={ANTHROPIC_BASE_URL:'https://api.z.ai/api/anthropic',ANTHROPIC_AUTH_TOKEN:'dummy',ANTHROPIC_DEFAULT_SONNET_MODEL:'glm-5.4'}
  assert.equal(provider({env},{ANTHROPIC_API_KEY:'other'}).ANTHROPIC_API_KEY,undefined)
  for(const k of Object.keys(env))assert.throws(()=>provider({env},{[k]:''}))
  assert.throws(()=>provider({env},{ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL+'.invalid'}))
})
test('bad output never counts',()=>{
  for(const data of ['garbage','{}',reply(job,'finance'),reply({sha:base},'code')])
    assert.throws(()=>validate(data,job,'code'))
})
function temp(t){
  const path=mkdtempSync(join(tmpdir(),'qb-test-'))
  t.after(()=>rmSync(path,{recursive:true,force:true}))
  return path
}
test('resume does not repeat model calls',t=>{
  const path=temp(t),calls=[]
  for(let i=0;i<2;i++)assert.ok(dispatch(job,path,()=>job,(j,r)=>{calls.push(r);return reply(j,r)}).every(p=>existsSync(p)))
  assert.deepEqual(calls,['code','finance'])
  assert.throws(()=>dispatch({...job,base:sha},path,()=>({...job,base:sha}),reply))
})
test('stale candidate discards the result and stops',t=>{
  let n=0
  assert.throws(()=>dispatch(job,temp(t),()=>n++?{sha:base}:job,reply),/Stale/)
})
test('uncertain execution never retries silently',t=>{
  const path=temp(t)
  assert.throws(()=>dispatch(job,path,()=>job,()=>'bad'))
  assert.throws(()=>dispatch(job,path,()=>job,reply),/EEXIST/)
})

test('CLI simulation: no tools, isolated secrets, two roles, no repeat',t=>{
  const path=temp(t)
  const env={HOME:path,PATH:path+':'+process.env.PATH,GH_TOKEN:'fake',
    ANTHROPIC_BASE_URL:'https://api.z.ai/api/anthropic',ANTHROPIC_AUTH_TOKEN:'test-only',
    ANTHROPIC_MODEL:'glm-5',OLIVIA_GLM_PLAN:'confirmed'}
  const stub=(name,body)=>writeFileSync(join(path,name),'#!/usr/bin/env node\n'+body,{mode:0o700})
  const fixture=Object.fromEntries(['pulls/904','issues/880','issues/903','commits/','pulls/904/files'].map(k=>[k,api()(k)]))
  stub('gh',`
    const k=process.argv[3].split('store-os/')[1].split('?')[0]
    console.log(JSON.stringify((${JSON.stringify(fixture)})[k.startsWith('commits/')?'commits/':k]))
  `)
  stub('claude',`
    const flags=process.argv.slice(2)
    if(flags.includes('--help')){
      console.log('--bare --tools --strict-mcp-config --disallowedTools --no-session-persistence --max-turns --output-format --model')
      process.exit(0)
    }
    const fs=require('node:fs')
    const msg=fs.readFileSync(0,'utf8')
    if(process.env.GH_TOKEN||fs.realpathSync(process.env.HOME)!==fs.realpathSync(process.cwd())||!flags.includes('--bare')||
       flags[flags.indexOf('--tools')+1]!==''||!flags.includes('--strict-mcp-config')||
       msg.includes('test-only')||!msg.includes('closeQueues.ts')) process.exit(1)
    const role=msg.includes('"role":"code"')?'code':'finance'
    fs.appendFileSync(__dirname+'/calls',role+'\\n')
    console.log((${reply.toString()})({sha:'${sha}'},role))
  `)
  const call=mode=>execFileSync(process.execPath,[fileURLToPath(new URL('./qb.mjs',import.meta.url)),mode],{env,encoding:'utf8'})
  const plan=JSON.parse(call('--plan'))
  assert.throws(()=>call('--run'))
  env.OLIVIA_REVIEW_PIN=plan.pin
  assert.ok(!existsSync(join(path,'calls')))
  call('--run')
  call('--run')
  assert.equal(readFileSync(join(path,'calls'),'utf8'),'code\nfinance\n')
})

test('hidden max-turns remains mandatory at invocation', async()=>{
  const {checkCli,invoke}=await import('./qb.mjs')
  const help='--bare --tools --strict-mcp-config --no-session-persistence --disallowedTools --output-format --model'
  checkCli(help)
  assert.throws(()=>checkCli(help.replace('--bare','')))
  assert.match(String(invoke),/'--max-turns','1'/)
})

test('another PR uses its own issues and allowlist, including dependency gates',()=>{
  const spec={pr:17,issues:[12],dependencies:[11],files:['src/other.ts']}
  const other=p=>p==='pulls/17'?{...pr,number:17}:p==='issues/11'?{state:'closed',labels:[{name:'status:done'}]}:
    p==='issues/12'?api()(p):p.startsWith('commits/')?api()(p):[{...row,filename:'src/other.ts'}]
  assert.equal(snapshot(other,spec).sha,sha)
  assert.ok(snapshot(p=>p==='issues/11'?api()(p):other(p),spec).wait)
  assert.throws(()=>snapshot(other,{...spec,files:[]}))
  assert.throws(()=>snapshot(other,{...spec,issues:[]}))
})
