import {existsSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {validate} from './qb.mjs'

// One trusted local state directory shared by all worktrees.
export async function execute(job,{root,check,run}){
  const {pr,sha,base,contract,role}=job
  if(!Number.isSafeInteger(pr)||pr<1||![sha,base].every(v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v))||
    typeof contract!=='string'||!/^[a-z0-9][a-z0-9._-]{0,80}$/i.test(contract)||
    !['code','finance','ux','testing','development'].includes(role))throw Error('Invalid identity')
  const dir=join(root,String(pr),role)
  mkdirSync(dir,{recursive:true,mode:0o700})
  const lock=join(dir,'active')
  const file=join(dir,[sha,base,contract].join('-')+'.json')
  const pending=file+'.pending'
  const fresh=async()=>{if(await check(job)!==true)throw Error('Stale or held candidate')}
  const verified=result=>validate(JSON.stringify({subtype:'success',result:JSON.stringify(result)}),job,role)
  writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600})
  try{
    await fresh()
    if(!existsSync(file)){
      if(!existsSync(pending)){
        writeFileSync(pending,'uncertain',{flag:'wx',mode:0o600})
        const result=verified(await run(job))
        writeFileSync(pending+'.tmp',JSON.stringify({...result,pr,base,contract,advisory:true}),{flag:'wx',mode:0o600})
        renameSync(pending+'.tmp',pending)
      }
      await fresh()
    }
    const source=existsSync(file)?file:pending
    const raw=readFileSync(source,'utf8')
    if(raw==='uncertain')throw Error('Prior inference uncertain, inspect before retry')
    const record=JSON.parse(raw)
    if(record.pr!==pr||record.contract!==contract||record.base!==base||record.advisory!==true)throw Error('Invalid cached identity')
    const result=verified(record)
    if(source===pending)renameSync(pending,file)
    return {...result,pr,base,contract,advisory:true}
  }finally{unlinkSync(lock)}
}
