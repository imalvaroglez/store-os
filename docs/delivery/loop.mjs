// Lazo local de continuación (#913): consulta el diagnóstico next.mjs, aplica
// inbox.mjs (detectar → acusar → reclamar), despacha al trabajador CLI elegible
// (GLM vía qb.mjs; cero costo), registra la siguiente acción y sobrevive al fin
// del trabajador reanudando por SHA/rama/PR. Se levanta explícitamente y
// consulta con pacing >= 300 s fuera de simulación.
// Coordinador único: UN solo loop.mjs por máquina. Una segunda instancia no
// compite: detecta la reserva activa del titular (lock con PID vivo) y espera;
// sólo archiva reservas huérfanas cuyo proceso ya no existe (protocolo QB).
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync,mkdtempSync,readdirSync,readFileSync,realpathSync,renameSync,rmSync,unlinkSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {detect,ack,claim,writerOf,alive,inboxDir,loadState,saveState,appendLedger,readLedger,github,labelsGh,PO_LOGIN} from './inbox.mjs'
import {develop} from './work.mjs'
import {inventory} from './next.mjs'
import {provider as glmProviderConfig,checkCli} from './qb.mjs'

const digest=text=>createHash('sha256').update(text).digest('hex')
const git=(cwd,...args)=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8',timeout:60000})

// #913.1: distinguir agotamiento de cuota de fallo transitorio, sin exponer credenciales.
export function classify(failure){
  const text=String(failure?.message??failure??'')
  if(/(?:quota|rate.?limit|exceed|payment|insufficient|usage.?limit|plan.?limit|\b402\b|\b429\b|credit)/i.test(text))return 'quota'
  if(/(?:ETIMEDOUT|ENOTFOUND|ECONNRESET|EAI_AGAIN|ECONNREFUSED|EPIPE|timed?\s?out|network|temporar|unavailable|\b503\b|reset by peer)/i.test(text))return 'transient'
  // Pausa o retención (check fallido, reserva ajena): interrupción, no fatal,
  // y no quema intentos del mandato.
  if(/(?:interrupt|SIGKILL|killed|aborted|stale or held)/i.test(text))return 'interrupted'
  return 'fatal'
}

// #913.2: vía GLM existente. Disponible sólo con cobertura confirmada, settings
// compatibles y CLI presente. Codex no se cablea en este incremento: sin Codex
// disponible, el trabajo elegible se despacha por GLM, como fija #913.
export function glmProviders({repo}){
  return [{
    id:'glm',
    probe(){
      if(process.env.OLIVIA_GLM_PLAN!=='confirmed')return 'sin-cobertura-confirmada'
      let config
      try{
        const file=join(homedir(),'.claude','settings.json')
        config=glmProviderConfig(existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{},process.env)
      }catch{return 'configuracion-glm-invalida'}
      try{checkCli(execFileSync('claude',['--help'],{encoding:'utf8',cwd:tmpdir(),timeout:10000}))}
      catch{return 'cli-claude-no-disponible'}
      return {ok:true,config}
    },
    // Plan de alcance acotado: sin herramientas, contrato + árbol existente.
    async plan(mandate,config){
      const files=git(repo,'ls-files').split('\n').filter(Boolean).slice(0,4000)
      const input=['Propón el alcance de archivos para el contrato. Sólo responde JSON {"files":["ruta"]}. '+
        'Rutas existentes del repositorio, máximo 12, sin secretos ni archivos de gobierno.',
        JSON.stringify({issue:mandate.issue,titulo:mandate.title,body:String(mandate.contractBody??'').slice(0,12000),arbol:files})].join('\n')
      let parsed
      try{parsed=parseWorkerJson(invokeClaude(input,tmpdir(),config,{timeoutMs:120000,maxTurns:1}))}
      catch(e){throw Error('plan-invalido: '+String(e.message??e).slice(0,120))}
      const allowed=new Set(files)
      const scope=(parsed.files??[]).filter(f=>allowed.has(f))
      if(!scope.length)throw Error('plan-sin-alcance')
      return {files:scope.slice(0,12)}
    },
    // Trabajador: edición TDD aislada en el worktree, entorno sin credenciales.
    async work(dir,job,config){
      const input=['Desarrollo TDD del contrato en este directorio. Rojo, luego verde, luego refactor. '+
        'No toques archivos fuera del alcance. Al terminar responde sólo JSON: '+
        '{"sha":"'+job.sha+'","tests":["comando o caso con resultado"],"summary":"qué cambió y evidencia"}.',
        JSON.stringify({issue:job.issue,alcance:job.files})].join('\n')
      let result
      try{result=parseWorkerJson(invokeClaude(input,dir,config,{timeoutMs:1800000,maxTurns:40,worker:true}))}
      catch(e){throw Error('worker-sin-resultado: '+String(e.message??e).slice(0,120))}
      if(result.sha!==job.sha||!Array.isArray(result.tests)||!result.tests.length||typeof result.summary!=='string')
        throw Error('worker-resultado-invalido')
      return result
    }
  }]
}

// Salida del trabajador: el resultado envuelto del CLI puede traer prosa
// alrededor del JSON del modelo (los proveedores no siempre obedecen «sólo
// JSON»). Intenta el parseo directo y luego extrae el primer objeto balanceado.
export function parseWorkerJson(raw){
  const envelope=JSON.parse(raw)
  const text=typeof envelope.result==='string'?envelope.result:''
  try{return JSON.parse(text)}catch{}
  const start=text.indexOf('{')
  if(start<0)throw Error('resultado sin JSON: '+text.slice(0,100))
  let depth=0,inString=false,escaped=false
  for(let i=start;i<text.length;i++){
    const ch=text[i]
    if(inString){
      if(escaped)escaped=false
      else if(ch==='\\')escaped=true
      else if(ch==='"')inString=false
      continue
    }
    if(ch==='"')inString=true
    else if(ch==='{')depth++
    else if(ch==='}'){depth--;if(!depth){
      try{return JSON.parse(text.slice(start,i+1))}catch{}
    }}
  }
  throw Error('JSON sin cerrar: '+text.slice(0,100))
}

function invokeClaude(input,cwd,config,{timeoutMs,maxTurns,worker=false}){
  const home=mkdtempSync(join(tmpdir(),'astra-worker-'))
  const args=['-p','--bare','--strict-mcp-config','--disallowedTools','mcp__*','--no-session-persistence',
    '--max-turns',String(maxTurns),'--output-format','json','--model',config.ANTHROPIC_MODEL]
  // El entorno del trabajador aísla HOME/config y no lleva credenciales de
  // GitHub; sí transporta el token GLM del modelo (parte de ...config). Las
  // entradas que recibe provienen sólo del PO y work.mjs verifica el alcance
  // entregado (archivos permitidos, sin secretos ni residuo ignorado).
  if(worker)args.push('--dangerously-skip-permissions')
  try{
    try{
      return execFileSync('claude',args,{input,cwd,timeout:timeoutMs,encoding:'utf8',maxBuffer:4000000,
        killSignal:'SIGKILL',env:{HOME:home,PATH:process.env.PATH,CLAUDE_CONFIG_DIR:home,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',...config}})
    }catch(e){
      // El CLI puede salir != 0 con envelope válido en stdout (p. ej. agotar
      // max-turns con stop_reason tool_use): el resultado es recuperable.
      if(typeof e.stdout==='string'&&e.stdout.trim().startsWith('{'))return e.stdout
      throw e
    }
  }finally{rmSync(home,{recursive:true,force:true})}
}

// Protocolo QB para árboles interrumpidos: sin proceso vivo ni respuesta
// recuperable, el árbol se conserva renombrado para inspección y se limpia el
// registro de worktrees para poder reintentar sin duplicar.
export function archivePreserved(root,issue,repo,now=Date.now()){
  const dir=join(root,'development',String(issue))
  if(!existsSync(dir))return []
  const archived=[]
  for(const entry of readdirSync(dir)){
    if(/^[0-9a-f]{64}$/.test(entry)&&!existsSync(join(dir,entry+'.json'))){
      try{renameSync(join(dir,entry),join(dir,entry+'.inspeccionado-'+now));archived.push(entry)}catch{}
    }
  }
  if(archived.length)try{git(repo,'worktree','prune')}catch{}
  return archived
}

// Reserva huérfana «active»: sólo se archiva si su PID ya no vive (protocolo
// QB). Una reserva con proceso vivo pertenece al titular y no se toca.
function orphanArchived(root,issue,repo){
  const lock=join(root,'development',String(issue),'active')
  if(!existsSync(lock))return false
  let pid=null
  try{pid=JSON.parse(readFileSync(lock,'utf8')).pid}catch{}
  if(alive(pid))return false
  archivePreserved(root,issue,repo)
  unlinkSync(lock)
  return true
}

// develop con recuperación: EEXIST de lock huérfano (PID muerto) e incertidumbre
// de árbol preservado se resuelven por protocolo y se reintenta una vez.
export async function developResilient(job,options,note){
  try{return await develop(job,options)}
  catch(e){
    const message=String(e?.message??e)
    if(/EEXIST/.test(message)&&orphanArchived(options.root,job.issue,options.repo)){
      note?.('reanudacion',{issue:job.issue,protocolo:'reserva-huerfana-archivada'})
      return await develop(job,options)
    }
    if(/uncertain/i.test(message)){
      archivePreserved(options.root,job.issue,options.repo)
      note?.('reanudacion',{issue:job.issue,protocolo:'arbol-preservado-archivado'})
      return await develop(job,options)
    }
    throw e
  }
}

// Candidato previo de una historia: rama local cuyo nombre menciona la issue
// (convención codex/<issue>-<slug>) con commits no alcanzables desde main.
// Recuperar el trabajo existente, nunca duplicarlo (#928).
export function candidateFor(number,cfg){
  const re=new RegExp('(^|[^0-9])0*'+number+'([^0-9]|$)')
  let best=null
  for(const line of git(cfg.repo,'for-each-ref','refs/heads','--format','%(committerdate:unix) %(refname:short) %(objectname)').split('\n').filter(Boolean)){
    const [date,branch,sha]=line.split(' ')
    if(!re.test(branch))continue
    let ahead
    try{ahead=Number(git(cfg.repo,'rev-list','--count','origin/main..'+branch).trim())}
    catch{try{ahead=Number(git(cfg.repo,'rev-list','--count','main..'+branch).trim())}
      catch{try{ahead=Number(git(cfg.repo,'rev-list','--count','HEAD..'+branch).trim())}catch{ahead=0}}} // fail-closed
    if(ahead>0&&(!best||Number(date)>best.date))best={branch,sha,date:Number(date)}
  }
  return best
}

// Despacho real: plan → develop (worktree aislado con evidencia) → rama + PR draft.
// Con mandate.base (candidato recuperado) el trabajador continúa sobre esa
// rama y ese SHA; sin base, parte de main en una rama nueva.
async function realDispatch(mandate,provider,cfg){
  const probed=provider.probe()
  if(probed.ok!==true)throw Error('proveedor-no-disponible: '+String(probed))
  const issue=mandate.issue
  const base=mandate.base
  let sha
  if(base?.sha&&/^[a-f0-9]{40}$/.test(base.sha)){sha=base.sha}
  else{
    if(base)throw Error('base-invalida: sha sin formato de commit') // fail-closed: nunca push a base.branch con sha desconocido
    try{sha=git(cfg.repo,'rev-parse','origin/main').trim()}
    catch{sha=git(cfg.repo,'rev-parse','HEAD').trim()}
  }
  const contract='astra-'+digest(String(mandate.contract)).slice(0,20)
  const plan=await provider.plan(mandate,probed.config)
  const job={issue,sha,contract,files:plan.files}
  const owned=async()=>!(await cfg.api.listPulls()).some(p=>p.state==='open'&&
    new RegExp('#'+issue+'\\b').test((p.title||'')+'\n'+(p.body||'')))
  const check=async()=>owned()&&!existsSync(join(cfg.reservationRoot,'PAUSE'))
  const runJob=async dir=>provider.work(dir,job,probed.config)
  const report=await developResilient(job,{repo:cfg.repo,root:cfg.reservationRoot,check,run:runJob},
    (kind,data)=>appendLedger(cfg.inboxDir,{kind,...data}))
  // Integración ordinaria: rama task + PR draft; nunca fusión ni publicación.
  const branch=base?.branch??'codex/astra-'+issue+'-'+contract
  const wt=join(cfg.reservationRoot,'development',String(issue),branch.replace(/\//g,'-'))
  git(cfg.repo,'worktree','add','--detach',wt,sha)
  try{
    for(const [path] of report.changes){
      if(!existsSync(join(report.path,path)))continue
      execFileSync('cp',[join(report.path,path),join(wt,path)])
      git(wt,'add',path)
    }
    git(wt,'commit','-m','feat('+issue+'): entrega del mandato detectado por el lazo local (Refs #'+issue+')\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>')
    git(wt,'push','origin','HEAD:refs/heads/'+branch)
    const pr=execFileSync('gh',['pr','create','--repo','imalvaroglez/store-os','--base','main','--head',branch,
      '--draft','--title','[#'+issue+'] '+String(mandate.title??'Mandato Astra').slice(0,80),
      '--body','Refs #'+issue+' · acuse astra-acuse:'+mandate.key+' · evidencia: '+report.tests.join(' | ')],
      {encoding:'utf8',timeout:60000}).trim()
    return {sha:report.sha,branch,pr}
  }finally{
    try{execFileSync('git',['-C',cfg.repo,'worktree','remove','--force',wt],{stdio:'ignore'})}catch{}
  }
}

function prioritize(found){
  const rank=m=>m.kind==='cambio'?(/P[01]\b/.test(m.fields?.prioridad??'')?0:1):2
  return [...found].sort((a,b)=>rank(a)-rank(b)||Date.parse(a.created_at)-Date.parse(b.created_at))
}

// Una pasada completa del lazo. `now`, `sleep` y adaptadores inyectables.
export async function step(cfg){
  cfg.now??=Date.now
  const record=(kind,data={})=>appendLedger(cfg.inboxDir,{kind,...data,ts:new Date(cfg.now()).toISOString()})
  if(existsSync(join(cfg.reservationRoot,'PAUSE'))){
    if(readLedger(cfg.inboxDir).at(-1)?.kind!=='pausa')record('pausa')
    return {paused:true}
  }
  let issues,comments,pulls
  try{[issues,comments,pulls]=await Promise.all([cfg.api.listIssues(),cfg.api.listComments(),cfg.api.listPulls()])}
  catch(e){
    record('impedimento',{causa:'red-o-github',tipo:classify(e),recuperable:true,detalle:String(e.message??e).slice(0,160)})
    return {impediment:'diagnostico'}
  }
  const baseline=JSON.parse(readFileSync(new URL('./migration.json',import.meta.url),'utf8'))
  const diag=inventory(issues,pulls.map(p=>({number:p.number})),baseline)
  const state=loadState(cfg.inboxDir)
  state.providers??={}
  state.mandates??={}
  const found=prioritize(detect(issues,comments,state,{po:cfg.po}))
  const bodies=new Map(issues.map(i=>[i.number,i.body]))
  // Contrato del trabajador por ruta: alta → cuerpo de la issue del PO;
  // cambio → texto del comentario MANDATO del PO o, si el cambio vino por
  // edición del cuerpo de una historia en curso, el cuerpo mismo (siempre
  // emitido por el PO; nunca texto de terceros).
  const contractText=m=>m.kind==='cambio'?(m.text??JSON.stringify(m.fields??{})):bodies.get(m.issue)
  for(const mandate of found){
    mandate.contractBody=contractText(mandate)
    record('detectado',{issue:mandate.issue,tipo:mandate.kind,key:mandate.key})
  }
  for(const mandate of found){
    const number=mandate.issue
    const issue=issues.find(i=>i.number===number)
    const writer=writerOf(number,{pulls,root:cfg.reservationRoot})
    const providers=cfg.providers??[]
    // Preflight de cobertura ANTES de reclamar: un acuse nunca anuncia un
    // reclamo que no va a ocurrir (#928).
    const probeOf=p=>{try{const r=p.probe?.();return r?.ok===true?'ok':String(r)}catch(e){return String(e.message??e)}}
    const sinEjecutor=!providers.length||providers.every(p=>
      (state.providers[p.id]?.until??0)>cfg.now()||probeOf(p)!=='ok')
    await ack(mandate,{api:cfg.api,state,actor:cfg.actor,
      action:writer?'entregar-al-titular':(sinEjecutor?'reclamar-y-esperar-ejecutor':'reclamar-y-despachar'),
      estado:writer?'escritor activo ('+writer.via+'); cambio registrado sin duplicar rama'
        :'sin escritor activo; reclamado por el lazo local'+(sinEjecutor?' (sin ejecutor disponible: queda pendiente, sin promesa de ejecución)':''),
      now:cfg.now(),persist:()=>saveState(cfg.inboxDir,state)})
    record('acuse',{issue:number,key:mandate.key,registroAAcuseMs:mandate.metrics.registroAAcuseMs})
    if(writer){
      mandate.phase='entregado'
      record('entrega-titular',{issue:number,via:writer.via,pr:writer.pr??null})
      continue
    }
    const labels=(issue?.labels??[]).map(l=>l.name??l)
    if(!issue||issue.state==='closed'||!labels.includes('status:por-iniciar')){
      // Historia en progreso sin escritor y con candidato previo: se recupera
      // la rama existente (no se duplica ni se mueve a por-iniciar) y queda
      // pendiente de despacho sobre ella (#928).
      const candidate=issue&&issue.state!=='closed'?candidateFor(number,cfg):null
      if(candidate){mandate.base=candidate;record('recuperado',{issue:number,rama:candidate.branch,sha:candidate.sha});continue}
      mandate.phase='inspeccion'
      record('impedimento',{issue:number,causa:'sin-escritor-con-estado-'+(labels.find(l=>l.startsWith('status:'))??'ninguno'),recuperable:false})
      continue
    }
    if(sinEjecutor){
      // Cobertura no confirmada: no se reclama; el mandato queda pendiente
      // con el acuse honesto ya publicado.
      record('impedimento',{issue:number,causa:'sin-ejecutor',recuperable:true,promesa:false})
      continue
    }
    await claim(number,{gh:cfg.gh})
    record('reclamado',{issue:number})
    saveState(cfg.inboxDir,state)
  }
  // Continuación: reanudar o despachar mandatos reclamados pendientes (#913.3).
  for(const mandate of Object.values(state.mandates)){
    if(mandate.phase!=='pendiente')continue
    if(!issues.some(i=>i.number===mandate.issue)){mandate.phase='cerrado';continue}
    mandate.contractBody??=contractText(mandate)
    const writer=writerOf(mandate.issue,{pulls,root:cfg.reservationRoot})
    if(writer?.via==='reserva'){record('titular-activo-local',{issue:mandate.issue,pid:writer.pid});continue}
    if(writer?.via==='pr'){mandate.phase='despachado';record('reanudado',{issue:mandate.issue,via:'pr',pr:writer.pr});continue}
    if(writer?.via==='evidencia'){mandate.phase='con-evidencia';record('siguiente-accion',{issue:mandate.issue,accion:'evaluacion-independiente'});continue}
    // Un mandato ya recibido en un paso anterior también recupera su
    // candidato (#928): sin base, la continuación despacharía desde main y
    // duplicaría el trabajo de Codex en vez de continuarlo.
    if(!mandate.base){
      const cand=candidateFor(mandate.issue,cfg)
      if(cand){mandate.base=cand;record('recuperado',{issue:mandate.issue,rama:cand.branch,sha:cand.sha})}
    }
    if((mandate.attempts??0)>=3){mandate.phase='inspeccion';record('impedimento',{issue:mandate.issue,causa:'intentos-agotados',recuperable:false});continue}
    const cooldowns=state.providers
    const eligible=(cfg.providers??[]).filter(p=>!(cooldowns[p.id]?.until>cfg.now()))
    if(!eligible.length){
      record('impedimento',{issue:mandate.issue,causa:'sin-ejecutor',recuperable:true,promesa:false,
        proveedores:(cfg.providers??[]).map(p=>{const probe=p.probe?.();return p.id+': '+(probe?.ok===true?'disponible (en enfriamiento por cuota)':String(probe))})})
      continue
    }
    saveState(cfg.inboxDir,state)
    let done=false,sawQuota=false,attemptUsed=false
    for(const provider of eligible){
      try{
        const result=await cfg.dispatch(mandate,provider,cfg)
        mandate.phase='despachado'
        record('despacho',{issue:mandate.issue,proveedor:provider.id,sha:result.sha,pr:result.pr??null})
        record('siguiente-accion',{issue:mandate.issue,accion:'evaluacion-independiente',sha:result.sha})
        done=true
        break
      }catch(e){
        const kind=classify(e)
        if(kind==='quota'){
          sawQuota=true
          attemptUsed=true
          cooldowns[provider.id]={until:cfg.now()+30*60000,causa:'quota'}
          record('impedimento',{issue:mandate.issue,causa:'quota',proveedor:provider.id,recuperable:true})
          continue // siguiente proveedor elegible
        }
        if(kind==='transient'){
          attemptUsed=true
          record('impedimento',{issue:mandate.issue,causa:'transitorio',proveedor:provider.id,recuperable:true,detalle:String(e.message??e).slice(0,160)})
        }else if(kind==='interrupted'){
          // Pausa o retención: no quema intentos del mandato.
          record('interrupcion',{issue:mandate.issue,proveedor:provider.id,recuperable:true})
        }else{
          attemptUsed=true
          record('impedimento',{issue:mandate.issue,causa:'fatal',proveedor:provider.id,detalle:String(e.message??e).slice(0,160),recuperable:false})
        }
        break
      }
    }
    if(attemptUsed)mandate.attempts=(mandate.attempts??0)+1
    if(!done&&sawQuota&&(cfg.providers??[]).every(p=>cooldowns[p.id]?.until>cfg.now()))
      record('impedimento',{issue:mandate.issue,causa:'sin-ejecutor',recuperable:true,promesa:false})
    saveState(cfg.inboxDir,state)
  }
  saveState(cfg.inboxDir,state)
  return {diagnostico:{issues:diag.issues.length},mandates:Object.keys(state.mandates).length}
}

// Lazo de larga vida. Parada segura: la señal corta ENTRE pasos, nunca un
// despacho en curso. Pacing mínimo de 300 s fuera de simulación.
export async function run(cfg){
  const interval=cfg.sim?Math.max(cfg.interval??0,0):Math.max(cfg.interval??300000,300000)
  const stopped=()=>cfg.stop?.()===true||cfg.signal?.aborted===true
  const sleep=cfg.sleep??(ms=>new Promise(r=>setTimeout(r,ms)))
  let iterations=0
  do{
    await step(cfg)
    iterations++
    if(cfg.once||stopped()||(cfg.deadline&&Date.now()>cfg.deadline))break
    await sleep(interval)
  }while(!stopped())
  return {iterations,stopped:stopped()||cfg.once===true}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const mode=process.argv[2]??'--run'
  if(mode!=='--run'&&mode!=='--once'&&mode!=='--status')throw Error('Usa --run, --once o --status')
  const dir=inboxDir()
  if(mode==='--status'){
    const state=loadState(dir)
    console.log(JSON.stringify({mandates:Object.values(state.mandates).map(m=>({issue:m.issue,tipo:m.kind,fase:m.phase,intentos:m.attempts})),
      rechazados:state.rejected,proveedores:state.providers,eventos:readLedger(dir).slice(-20)},null,2))
  }else{
    const api=github()
    const repo=realpathSync(process.cwd())
    const cfg={api,gh:labelsGh(),inboxDir:dir,reservationRoot:join(homedir(),'.local','state','store-os','reviews'),
      repo,po:PO_LOGIN,actor:api.actorLogin(),providers:glmProviders({repo}),
      dispatch:(mandate,provider,c)=>realDispatch(mandate,provider,c),
      sleep:ms=>new Promise(r=>setTimeout(r,ms)),once:mode==='--once'}
    let stopping=false
    const stop=()=>{if(!stopping){stopping=true;console.error('Parada segura solicitada; terminando el paso en curso')}}
    process.on('SIGINT',stop).on('SIGTERM',stop)
    cfg.stop=()=>stopping
    console.log(JSON.stringify(await run(cfg)))
  }
}
