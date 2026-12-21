import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {develop} from './work.mjs'

function fixture(t){
  const repo=mkdtempSync(join(tmpdir(),'qb-work-'))
  t.after(()=>rmSync(repo,{force:true,recursive:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8'}).trim()
  git('init','-q')
  writeFileSync(join(repo,'.gitignore'),'.env\n.env.local\n')
  git('-c','user.name=fixture','-c','user.email=test@example.invalid','add','.gitignore')
  git('-c','user.name=fixture','-c','user.email=test@example.invalid','commit','-qm','base')
  const sha=git('rev-parse','HEAD')
  const job={issue:15,sha,contract:'v1',files:['src.ts']}
  const opts={repo,root:join(repo,'.git','astra'),check:async()=>true,run:async dir=>{
    writeFileSync(join(dir,'src.ts'),'change')
    return {sha,tests:['red','green'],summary:'test evidence'}
  }}
  return {job,opts}
}
test('one isolated writer per issue across candidates, reuse local evidence',async t=>{
  const {job,opts}=fixture(t)
  const a=await develop(job,{...opts,run:async dir=>{
    await assert.rejects(develop({...job,contract:'v2'},opts),/EEXIST/)
    return opts.run(dir)
  }})
  assert.equal(readFileSync(join(a.path,'src.ts'),'utf8'),'change')
  assert.deepEqual(await develop(job,{...opts,run:()=>assert.fail()}),a)
  writeFileSync(join(a.path,'src.ts'),'edited')
  await assert.rejects(develop(job,opts),/changed/)
})
test('preserve interrupted work and never repeat uncertain calls',async t=>{
  const {job,opts}=fixture(t)
  let path
  await assert.rejects(develop(job,{...opts,run:async dir=>{path=dir;await opts.run(dir);throw Error('interrupted')}}))
  assert.equal(readFileSync(join(path,'src.ts'),'utf8'),'change')
  await assert.rejects(develop(job,opts),/uncertain/)
})
test('holds, scope escapes, wrong SHA and unrelated changes block delivery',async t=>{
  const {job,opts}=fixture(t)
  await assert.rejects(develop(job,{...opts,check:()=>false}),/held/)
  await assert.rejects(develop({...job,files:['../outside']},opts),/scope/)
  await assert.rejects(develop(job,{...opts,run:async dir=>({...await opts.run(dir),sha:'b'.repeat(40)})}),/identity/)
  await assert.rejects(develop({...job,contract:'v2',files:['different']},opts),/scope/)
})
test('gitignored files left by a worker fail closed instead of vanishing',async t=>{
  const {job,opts}=fixture(t)
  await assert.rejects(develop(job,{...opts,run:async dir=>{
    const done=await opts.run(dir)
    writeFileSync(join(dir,'.env'),'SECRET=1')
    return done
  }}),/Ignored files present/)
  // Known build artifacts stay usable while real debris still blocks.
  await assert.rejects(develop({...job,contract:'v2'},{...opts,run:async dir=>{
    const done=await opts.run(dir)
    writeFileSync(join(dir,'.env.local'),'x=1')
    return done
  }}),/Ignored files present/)
})
