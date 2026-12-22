// Entrada operativa desde GitHub (#922). GitHub es el canal durable: sólo las
// issues del PO y sus comentarios MANDATO con campos estructurados son mandatos.
// Nunca se interpreta texto de terceros ni comentarios sin encabezado. El
// estado durable en ~/.local/state/store-os/inbox/ hace la lectura idempotente.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {appendFileSync,existsSync,mkdirSync,readdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setIssueStatus,tryStatusFromLabels} from '../../scripts/issue-status-lib.mjs'

export const PO_LOGIN=process.env.STORE_OS_PO||'imalvaroglez'
const digest=text=>createHash('sha256').update(text).digest('hex')
const short=sha=>sha.slice(0,8)
const HEADER=/^MANDATO\b/
const FIELDS=['prioridad','accion','alcance']
const firstLine=text=>String(text??'').split('\n')[0].trim()

function reject(state,id,reason){if(!state.rejected[id])state.rejected[id]={reason,at:null}}

// Campos estructurados del encabezado MANDATO. Cualquier otra línea se ignora.
export function fields(body){
  const parsed={}
  for(const line of String(body??'').split('\n').slice(1)){
    const m=/^([a-záéíóúñ]+)\s*:\s*(\S.*)$/i.exec(line.trim())
    if(m&&FIELDS.includes(m[1].toLowerCase()))parsed[m[1].toLowerCase()]=m[2].trim().slice(0,200)
  }
  return parsed
}

// Detecta altas nuevas (issue del PO) y cambios urgentes (comentario MANDATO
// del PO sobre issue abierta). Muta `state` para que relecturas no dupliquen.
export function detect(issues,comments,state,{po=PO_LOGIN}={}){
  const detected=[]
  const open=new Map(issues.filter(i=>i.state!=='closed'&&!i.pull_request).map(i=>[i.number,i]))
  for(const issue of open.values()){
    if(issue.user?.login!==po)continue // alta de tercero no es mandato
    const labels=(issue.labels??[]).map(l=>l.name??l)
    const status=tryStatusFromLabels(labels)
    if(!status){reject(state,'alta:'+issue.number,'estado-no-canonico');continue}
    // Una épica no es trabajo despachable: exige descomposición del PO en
    // historias incrementales antes de llegar a un trabajador.
    if(labels.includes('epica')){reject(state,'alta:'+issue.number,'epica-no-despachable');continue}
    // Alta = trabajo nuevo admitido sin responsable. Lo ya en curso se
    // gobierna por MANDATO (cambio), no como alta.
    if(status!=='por-iniciar')continue
    const contract=digest(issue.body??'')
    const key='alta:'+issue.number+':'+contract
    if(state.mandates[key])continue
    const mandate={key,kind:'alta',issue:issue.number,title:issue.title,contract,status,
      created_at:issue.created_at,received:null,ack:null,attempts:0,phase:'pendiente'}
    state.mandates[key]=mandate
    detected.push(mandate)
  }
  // Cambio de mandato por edición del cuerpo (p. ej. política PO añadida a una
  // historia ya en curso): primera lectura fija la línea base sin emitir; un
  // digest distinto emite `cambio` con el texto del cuerpo. En por-iniciar el
  // propio alta ya cubre el cambio de contrato, no se duplica.
  for(const issue of open.values()){
    if(issue.user?.login!==po)continue
    const labels=(issue.labels??[]).map(l=>l.name??l)
    const status=tryStatusFromLabels(labels)
    if(!status||status==='por-iniciar')continue
    if(labels.includes('epica'))continue // épica: sólo descomposición del PO
    const contract=digest(issue.body??'')
    state.bodySeen??={}
    const prior=state.bodySeen[issue.number]
    state.bodySeen[issue.number]=contract
    if(prior===undefined||prior===contract)continue
    const key='cambio-body:'+issue.number+':'+contract
    if(state.mandates[key])continue
    const mandate={key,kind:'cambio',issue:issue.number,fields:{},contract,text:issue.body??'',
      created_at:issue.updated_at??issue.created_at,received:null,ack:null,attempts:0,phase:'pendiente'}
    state.mandates[key]=mandate
    detected.push(mandate)
  }
  for(const comment of comments){
    if(!open.has(comment.issue))continue
    if(!HEADER.test(firstLine(comment.body)))continue // texto arbitrario: no se interpreta
    if(comment.user?.login!==po){reject(state,'comentario:'+comment.id,'autor-no-autorizado');continue}
    const parsed=fields(comment.body)
    if(!Object.keys(parsed).length){reject(state,'comentario:'+comment.id,'mandato-sin-campos');continue}
    const contract=digest(comment.body)
    const key='cambio:'+comment.issue+':'+comment.id+':'+contract
    if(state.mandates[key])continue
    const mandate={key,kind:'cambio',issue:comment.issue,fields:parsed,contract,text:comment.body,
      created_at:comment.created_at,received:null,ack:null,attempts:0,phase:'pendiente'}
    state.mandates[key]=mandate
    detected.push(mandate)
  }
  return detected
}

// Acuse verificable: acredita recepción en estado durable ANTES de publicar,
// y sólo afirma lo ya hecho. Idempotente por marcador con la clave del mandato.
export async function ack(mandate,{api,state,actor,action,estado,now=Date.now(),persist}){
  if(!mandate.received){
    mandate.received=now
    persist?.() // recepción acreditada antes de reclamar nada
  }
  if(mandate.ack)return mandate.ack
  const marker='astra-acuse:'+mandate.key
  const body=['**Acuse Astra** · '+new Date(now).toISOString(),
    'contrato: #'+mandate.issue+'@'+short(mandate.contract)+' · mandato: '+mandate.kind+
      (mandate.fields?' ('+JSON.stringify(mandate.fields)+')':''),
    'responsable: coordinador local Astra (actor '+actor+')',
    'siguiente acción: '+action,
    'estado real: '+estado,
    marker].join('\n')
  const prior=(await api.commentsOf(mandate.issue))
    .find(c=>c.user?.login===actor&&c.body?.includes(marker))
  const posted=prior??await api.postComment(mandate.issue,body)
  mandate.ack={commentId:posted.id,url:posted.html_url,at:now}
  mandate.metrics={registroAAcuseMs:now-Date.parse(mandate.created_at)}
  persist?.()
  return mandate.ack
}

// Reclamo canónico vía issue-status (por-iniciar → en-progreso). Sólo sin escritor.
export function claim(number,{gh}){
  return setIssueStatus({gh,number,to:'en-progreso'})
}

export const alive=pid=>{try{process.kill(pid,0);return true}catch(e){return e?.code==='EPERM'}}
const references=(item,n)=>new RegExp('#'+n+'\\b').test((item.title||'')+'\n'+(item.body||''))

// Escritor activo: reserva local viva, evidencia local, árbol preservado o PR abierto.
export function writerOf(number,{pulls=[],root}){
  const dir=join(root,'development',String(number))
  if(existsSync(dir)){
    const entries=readdirSync(dir)
    const active=entries.includes('active')?(()=>{try{return JSON.parse(readFileSync(join(dir,'active'),'utf8'))}catch{return null}})():null
    if(active&&alive(active.pid))return {via:'reserva',pid:active.pid}
    if(entries.some(e=>e.endsWith('.json')))return {via:'evidencia'}
    if(entries.some(e=>/^[0-9a-f]{64}$/.test(e)))return {via:'worktree-preservado'}
  }
  const pr=pulls.find(p=>p.state==='open'&&references(p,number))
  return pr?{via:'pr',pr:pr.number,branch:pr.head?.ref}:null
}

export function inboxDir(root=join(homedir(),'.local','state','store-os','inbox')){
  mkdirSync(root,{recursive:true,mode:0o700})
  return root
}
export function loadState(dir){
  try{return JSON.parse(readFileSync(join(dir,'state.json'),'utf8'))}
  catch{return {mandates:{},rejected:{},providers:{}}}
}
export function saveState(dir,state){
  const tmp=join(dir,'state.json.tmp')
  writeFileSync(tmp,JSON.stringify(state,null,2),{mode:0o600})
  renameSync(tmp,join(dir,'state.json'))
}
export function appendLedger(dir,event){
  appendFileSync(join(dir,'ledger.jsonl'),JSON.stringify({ts:event.ts??new Date().toISOString(),...event})+'\n',{mode:0o600})
}
export function readLedger(dir){
  try{return readFileSync(join(dir,'ledger.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(l=>JSON.parse(l))}
  catch{return []}
}

function ghRun(args,options={}){
  return execFileSync('gh',args,{encoding:'utf8',maxBuffer:64*1024*1024,timeout:60000,...options})
}
// Adaptador REST real. Sólo suscripciones/CLI existentes (gh autenticado).
export function github(repo='imalvaroglez/store-os'){
  const api=(path,pages=false)=>JSON.parse(ghRun(['api','repos/'+repo+'/'+path,...(pages?['--paginate','--slurp']:[])]))
  return {
    listIssues:async()=>api('issues?state=open&per_page=100',true).flat(),
    listComments:async()=>api('issues/comments?per_page=100',true).flat()
      .map(c=>({id:c.id,issue:Number(c.issue_url.split('/').pop()),user:{login:c.user?.login},body:c.body,created_at:c.created_at})),
    listPulls:async()=>api('pulls?state=open&per_page=100',true).flat(),
    commentsOf:async n=>api('issues/'+n+'/comments?per_page=100'),
    postComment:async(n,body)=>({id:0,html_url:ghRun(['issue','comment',String(n),'--repo',repo,'--body',body],{timeout:30000}).trim()}),
    actorLogin:()=>JSON.parse(ghRun(['api','user'])).login
  }
}
export function labelsGh(repo='imalvaroglez/store-os'){
  return {
    getIssueLabels:async n=>JSON.parse(ghRun(['api','repos/'+repo+'/issues/'+n])).labels.map(l=>l.name),
    replaceLabels:async(n,names)=>{ghRun(['api','repos/'+repo+'/issues/'+n+'/labels','-X','PUT','--input','-'],
      {input:JSON.stringify(names),timeout:30000})}
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.argv.length>2)throw Error('Sin argumentos: una pasada de detección y acuse')
  const dir=inboxDir()
  const state=loadState(dir)
  const api=github()
  const [issues,comments,pulls]=await Promise.all([api.listIssues(),api.listComments(),api.listPulls()])
  const found=detect(issues,comments,state,{po:PO_LOGIN})
  const actor=api.actorLogin()
  for(const mandate of found){
    appendLedger(dir,{kind:'detectado',issue:mandate.issue,tipo:mandate.kind,key:mandate.key})
    const writer=writerOf(mandate.issue,{pulls,root:join(homedir(),'.local','state','store-os','reviews')})
    await ack(mandate,{api,state,actor,
      action:writer?'entregar-al-titular':'detectado-por-el-lazo-local',
      estado:writer?'escritor activo ('+writer.via+'); cambio registrado sin duplicar rama'
        :'recibido; el lazo local reclama al levantarse (node docs/delivery/loop.mjs)',
      persist:()=>saveState(dir,state)})
    appendLedger(dir,{kind:'acuse',issue:mandate.issue,key:mandate.key,url:mandate.ack.url,
      registroAAcuseMs:mandate.metrics.registroAAcuseMs})
  }
  saveState(dir,state)
  console.log(JSON.stringify({detectados:found.map(m=>({issue:m.issue,tipo:m.kind,contrato:short(m.contract)})),
    rechazados:Object.keys(state.rejected).length},null,2))
}
