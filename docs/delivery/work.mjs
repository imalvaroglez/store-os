import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync,lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

const hash=value=>createHash('sha256').update(value).digest('hex')
const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:'pipe',timeout:60000})
const artifacts=new Set(['node_modules','dist'])
function inspect(path,{files,sha}){
  if(git(path,'rev-parse','HEAD').trim()!==sha)throw Error('Worktree identity changed')
  // --exclude-standard hides gitignored debris: a worker leaving .env or
  // secrets.local would escape both the scope check and the evidence record.
  const ignored=git(path,'ls-files','-z','--others','--ignored','--exclude-standard')
    .split('\0').filter(Boolean).filter(p=>!artifacts.has(p))
  if(ignored.length)throw Error('Ignored files present in worktree')
  const paths=[git(path,'diff','--name-only','-z','HEAD'),git(path,'ls-files','-z','--others','--exclude-standard')]
    .join('').split('\0').filter(Boolean).sort()
  if(!paths.length||paths.some(p=>!files.includes(p)))throw Error('Changed files outside scope')
  return paths.map(p=>{
    const name=join(path,p)
    if(!existsSync(name))return [p,'deleted']
    const stat=lstatSync(name)
    if(!stat.isFile()||stat.nlink!==1)throw Error('Unsafe scope')
    return [p,stat.mode,hash(readFileSync(name))]
  })
}

// Trusted coordinator supplies a live ownership/dependency check and a bounded CLI worker.
// Keep unpublished work even after failure. Never stage or push from a worker.
export async function develop(job,{repo,root,check,run}){
  const {issue,sha,contract,files}=job
  if(!Number.isSafeInteger(issue)||issue<=0||!/^[a-f0-9]{40}$/.test(sha)||!contract||
    !Array.isArray(files)||!files.length||files.some(f=>typeof f!=='string'||f.split('/').some(s=>!s||s==='..'||s==='.'||s==='.git')))
    throw Error('Invalid development scope')
  const dir=join(root,'development',String(issue))
  mkdirSync(dir,{mode:0o700,recursive:true})
  const lock=join(dir,'active')
  const key=hash(JSON.stringify(job))
  const path=join(dir,key)
  const report=path+'.json'
  const fresh=async()=>{if(await check(job)!==true||existsSync(join(root,'PAUSE')))throw Error('Stale or held assignment')}
  writeFileSync(lock,JSON.stringify({pid:process.pid,key,sha,path}),{flag:'wx',mode:0o600})
  try{
    await fresh()
    if(!existsSync(report)){
      if(existsSync(path))throw Error('Prior execution uncertain, inspect preserved worktree')
      git(repo,'worktree','add','--detach',path,sha)
      const data=await run(path,job)
      if(data?.sha!==sha||!Array.isArray(data.tests)||!data.tests.length||!data.summary)throw Error('Invalid result identity')
      const record={issue,sha,key,path,changes:inspect(path,job),summary:data.summary,tests:data.tests,advisory:true}
      writeFileSync(report+'.tmp',JSON.stringify(record),{flag:'wx',mode:0o600})
      renameSync(report+'.tmp',report)
    }
    await fresh()
    const saved=JSON.parse(readFileSync(report,'utf8'))
    if(saved.key!==key||saved.sha!==sha||saved.path!==path||saved.issue!==issue||saved.advisory!==true||
      JSON.stringify(saved.changes)!==JSON.stringify(inspect(path,job)))throw Error('Evidence or worktree changed')
    return saved
  }finally{unlinkSync(lock)}
}
