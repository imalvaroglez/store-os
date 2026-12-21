// Simulación local de la entrada y del lazo (#913/#922): GitHub de fixtures,
// trabajadores guionizados y demo extremo a extremo. Nunca toca GitHub real
// ni publica nada; exige STORE_OS_INBOX_SIM=1 y sólo escribe en tmpdir.
import {execFileSync} from 'node:child_process'
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {appendLedger} from './inbox.mjs'
import {step,archivePreserved} from './loop.mjs'
import {route} from './next.mjs'
import {develop} from './work.mjs'

export const FIXTURES=new URL('./fixtures/inbox/',import.meta.url)
const git=(cwd,...args)=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8',stdio:'pipe',timeout:60000})

// Repositorio git de prueba: base con el archivo del contrato sintético.
export function simRepo(){
  const repo=mkdtempSync(join(tmpdir(),'astra-simrepo-'))
  git(repo,'init','-q')
  mkdirSync(join(repo,'sim'))
  writeFileSync(join(repo,'sim','entrega.txt'),'base\n')
  git(repo,'-c','user.name=fixture','-c','user.email=sim@example.invalid','add','.')
  git(repo,'-c','user.name=fixture','-c','user.email=sim@example.invalid','commit','-qm','base sintetica')
  return {repo,sha:git(repo,'rev-parse','HEAD').trim()}
}

// GitHub y etiquetas de fixtures. Los acuses y PRs de la simulación se
// registran en outbox.json / prs.json, nunca en la red.
export function simServer(dir){
  const control={failNetwork:false}
  const read=name=>JSON.parse(readFileSync(join(dir,name),'utf8'))
  const write=(name,data)=>writeFileSync(join(dir,name),JSON.stringify(data,null,2))
  const guard=()=>{if(control.failNetwork)throw Error('network error: simulado, host inalcanzable')}
  const api={
    listIssues:async()=>{guard();return read('issues.json')},
    listComments:async()=>{guard();return read('comments.json')},
    listPulls:async()=>{guard();return read('prs.json')},
    commentsOf:async n=>{guard();return [...read('comments.json'),...read('outbox.json')].filter(c=>c.issue===Number(n))},
    postComment:async(n,body)=>{
      const out=read('outbox.json')
      const posted={id:9000+out.length+1,issue:Number(n),user:{login:read('actor.json').login},body,created_at:new Date().toISOString()}
      out.push(posted);write('outbox.json',out)
      return {id:posted.id,html_url:'sim://issue-'+n+'/comments/'+posted.id}},
    createPR:async opts=>{
      const prs=read('prs.json')
      const pr={number:9100+prs.length,state:'open',draft:true,title:opts.title,body:opts.body,
        head:{ref:opts.branch,sha:opts.sha},base:{ref:'main',sha:'b'.repeat(40)},user:{login:read('actor.json').login},labels:[]}
      prs.push(pr);write('prs.json',prs)
      return pr}}
  const gh={
    getIssueLabels:async n=>read('labels.json')[String(n)]??[],
    replaceLabels:async(n,names)=>{
      const all=read('labels.json');all[String(n)]=names;write('labels.json',all)
      if(JSON.stringify(all[String(n)])!==JSON.stringify(names))throw Error('read-after-write fallo')}}
  const register=(issue,login,body,created_at)=>{ // registrar un mandato nuevo en la cola local
    const cs=read('comments.json')
    cs.push({id:6000+cs.length+1,issue,user:{login},body,created_at:created_at??new Date().toISOString()})
    write('comments.json',cs)}
  return {api,gh,register,read,write,dir,control}
}

// Proveedores guionizados: cada intento consume un desenlace de su cola.
export function scriptedProviders({glm=['ok'],codex=['ok'],probes={}}={}){
  const mk=(id,outcomes)=>({id,probe:()=>probes[id]??{ok:true},next:()=>outcomes.shift()??'ok'})
  return [mk('glm',[...glm]),mk('codex',[...codex])]
}

// Despacho simulado: reproduce la semántica del despacho real (develop con
// worktree aislado, archivo preservado ante interrupción, PR draft local).
export function simDispatch(){
  return async (mandate,provider,cfg)=>{
    const probe=provider.probe()
    if(probe.ok!==true)throw Error('provider unavailable: '+String(probe)+' (simulado)')
    const outcome=provider.next()
    if(outcome==='quota')throw Error('quota exceeded: plan limit reached (simulado)')
    if(outcome==='transient')throw Error('network error: connection reset by peer (simulado)')
    const sha=git(cfg.repo,'rev-parse','HEAD').trim()
    const job={issue:mandate.issue,sha,contract:'sim-'+String(mandate.contract).slice(0,10),files:['sim/entrega.txt']}
    const attempt=async()=>develop(job,{repo:cfg.repo,root:cfg.reservationRoot,
      check:async()=>!existsSync(join(cfg.reservationRoot,'PAUSE')),
      run:async dir=>{
        if(outcome==='interrupted'){
          writeFileSync(join(dir,'sim','entrega.txt'),'parcial interrumpido\n')
          throw Error('worker interrupted (simulado)')
        }
        writeFileSync(join(dir,'sim','entrega.txt'),'entrega del mandato #'+mandate.issue+'\n')
        return {sha,tests:['node --test sim (simulado): 1 passed'],summary:'entrega sintetica del mandato'}
      }})
    let report
    try{report=await attempt()}
    catch(e){
      if(!/uncertain/i.test(String(e.message)))throw e
      archivePreserved(cfg.reservationRoot,mandate.issue,cfg.repo)
      appendLedger(cfg.inboxDir,{kind:'reanudacion',issue:mandate.issue,protocolo:'arbol-preservado-archivado'})
      report=await attempt()
    }
    const pr=await cfg.api.createPR({branch:'codex/sim-'+mandate.issue,sha,
      title:'[sim] Entrega del mandato #'+mandate.issue,body:'Refs #'+mandate.issue+' · astra-acuse:'+mandate.key})
    return {sha,branch:pr.head.ref,pr:pr.number}
  }
}

// Demo extremo a extremo en simulación total. Ningún evento publica nada.
export async function runDemo(){
  if(process.env.STORE_OS_INBOX_SIM!=='1')throw Error('La demo exige STORE_OS_INBOX_SIM=1')
  const dir=mkdtempSync(join(tmpdir(),'astra-sim-'))
  cpSync(fileURLToPath(FIXTURES),dir,{recursive:true})
  const {repo}=simRepo()
  const server=simServer(dir)
  const inboxDir=join(dir,'inbox-state')
  const reservationRoot=join(dir,'reservas')
  mkdirSync(inboxDir,{mode:0o700});mkdirSync(reservationRoot,{mode:0o700})
  let clock=Date.parse('2026-12-21T12:00:00Z')
  const etapas=[]
  const cfg={api:server.api,gh:server.gh,inboxDir,reservationRoot,repo,po:'imalvaroglez',actor:'astra-local',
    providers:scriptedProviders({glm:['interrupted','ok'],codex:['ok']}),dispatch:simDispatch(),
    now:()=>clock,sleep:async()=>{clock+=300000},sim:true}
  const events=kind=>{try{return readFileSync(join(inboxDir,'ledger.jsonl'),'utf8').trim().split('\n')
    .filter(Boolean).map(l=>JSON.parse(l)).filter(e=>e.kind===kind)}catch{return []}}

  etapas.push('registrado') // alta #997 + MANDATO en #903 ya presentes en fixtures
  const tick=async etiqueta=>{await step(cfg);clock+=60000;etapas.push(etiqueta)}
  await tick('detectado-acusado-reclamado-interrumpido')   // #997: acuse + reclamo + interrupción; #903: entrega al titular
  await tick('recuperado-continuado-despachado')            // archivo preservado, reanudación, PR draft, siguiente acción
  const despachado=Object.values(JSON.parse(readFileSync(join(inboxDir,'state.json'),'utf8')).mandates)
    .find(m=>m.phase==='despachado'&&m.kind==='alta')
  const pr=server.read('prs.json').find(p=>p.head.ref==='codex/sim-'+despachado.issue)
  const verdict={revisor:'independiente-simulado',dictamen:'clear',sha:pr.head.sha,independiente:true}
  appendLedger(inboxDir,{kind:'evaluacion',issue:despachado.issue,...verdict,ts:new Date(clock).toISOString()})
  const accion=route({number:pr.number,head:pr.head,base:pr.base,mergeable:true,mergeable_state:'clean',draft:pr.draft},
    [{name:'ci-required',conclusion:'success',head_sha:pr.head.sha,app:{slug:'github-actions'}}])
  appendLedger(inboxDir,{kind:'elegibilidad-simulada',issue:despachado.issue,accion,publicado:false,ts:new Date(clock).toISOString()})
  etapas.push('evaluado-elegibilidad-simulada')

  server.register(996,'imalvaroglez','MANDATO\nprioridad: P1\naccion: atender la solicitud con el contrato vigente','2026-12-21T11:55:00Z')
  cfg.providers=scriptedProviders({glm:['quota'],codex:['quota']})
  await tick('cuota-agotada-ambos-recuperable')
  clock+=31*60000 // el enfriamiento por cuota expira
  server.control.failNetwork=true
  await tick('red-caida-recuperable')
  server.control.failNetwork=false
  cfg.providers=scriptedProviders({probes:{glm:'equipo no disponible (simulado)',codex:'autenticacion no disponible (simulado)'}})
  await tick('equipo-no-disponible-visible')
  writeFileSync(join(reservationRoot,'PAUSE'),'')
  await step(cfg);etapas.push('pausa-respetada')

  const acks=server.read('outbox.json')
  const impedimentos=events('impedimento')
  const latencias=events('acuse').map(e=>e.registroAAcuseMs)
  return {etapas,publicaciones:0,intervencionesPO:0,
    acks:acks.map(a=>({issue:a.issue,marcador:/astra-acuse:(\S+)/.exec(a.body)?.[1]??null,
      contrato:/contrato: #\d+@[0-9a-f]+/.exec(a.body)?.[0]??null})),
    impedimentos:impedimentos.map(i=>({causa:i.causa,recuperable:i.recuperable,promesa:i.promesa??null})),
    metricas:{registroAAcuseMs:latencias,mandatosPendientes:Object.values(
      JSON.parse(readFileSync(join(inboxDir,'state.json'),'utf8')).mandates).filter(m=>m.phase==='pendiente').length},
    dirs:{repo,inboxDir,reservationRoot,server:dir}}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv[2]!=='demo')throw Error('Usa: STORE_OS_INBOX_SIM=1 node docs/delivery/sim.mjs demo')
  const report=await runDemo()
  delete report.dirs
  console.log(JSON.stringify(report,null,2))
}
