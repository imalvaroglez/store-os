// Trusted local manifest only. Never consume a manifest from the reviewed branch.
import {execFileSync} from 'node:child_process'
import {readFileSync,existsSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {snapshot,provider,checkCli,invoke,validate} from './qb.mjs'
import {execute} from './queue.mjs'

export async function review(spec,{root,inspect,ask,pin}){
  const {pr,acceptance,role}=spec
  if(!['code','finance'].includes(role)||!acceptance?.id||!acceptance.scope||!acceptance.states||
    !/^F[0-3]$/.test(acceptance.risk))throw Error('Incomplete review contract')
  if(pr===904)throw Error('Reserved for pilot adapter')
  const contract=createHash('sha256').update(JSON.stringify(spec)).digest('hex')
  const initial=inspect(spec)
  if(initial.wait)return {pr,role,wait:initial.wait}
  const fingerprint=job=>createHash('sha256').update(JSON.stringify([contract,job.sha,job.base,job.patches])).digest('hex')
  const expected=fingerprint(initial)
  if(!ask)return {pr,role,sha:initial.sha,base:initial.base,contract,pin:expected}
  if(pin!==expected)throw Error('New inspection required')
  const {sha,base}=initial
  const check=()=>{
    if(existsSync(join(root,'PAUSE')))return false
    const live=inspect(spec)
    return !live.wait&&fingerprint(live)===pin
  }
  return execute({pr,role,sha,base,contract:expected},{root,check,run:()=>ask(initial,role,acceptance)})
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const [mode,path,pin]=process.argv.slice(2)
  if(!['--plan','--run'].includes(mode)||!path)throw Error('Expected --plan or --run and a trusted manifest')
  const spec=JSON.parse(readFileSync(path,'utf8'))
  const root=join(homedir(),'.local','state','store-os','reviews')
  let ask
  if(mode==='--run'){
    if(process.env.OLIVIA_GLM_PLAN!=='confirmed')throw Error('Check GLM subscription')
    const config=provider(JSON.parse(readFileSync(join(homedir(),'.claude','settings.json'),'utf8')),process.env)
    checkCli(execFileSync('claude',['--help'],{encoding:'utf8',cwd:tmpdir(),timeout:10000}))
    ask=(job,role,acceptance)=>validate(invoke(job,role,config,acceptance),job,role)
  }
  console.log(JSON.stringify(await review(spec,{root,inspect:s=>snapshot(undefined,s),ask,pin})))
}
