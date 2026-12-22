import test from 'node:test'
import assert from 'node:assert/strict'
import {cpSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {step,run,classify} from './loop.mjs'
import {loadState,saveState,readLedger} from './inbox.mjs'
import {simServer,simRepo,scriptedProviders,simDispatch,FIXTURES} from './sim.mjs'

test('clasificación: cuota, transitorio, interrupción, fatal',()=>{
  assert.equal(classify('quota exceeded for the GLM plan'),'quota')
  assert.equal(classify('429 rate limit exceeded'),'quota')
  assert.equal(classify('Error: payment required 402'),'quota')
  assert.equal(classify('ETIMEDOUT after 30s'),'transient')
  assert.equal(classify('network error: connection reset by peer'),'transient')
  assert.equal(classify('temporarily unavailable (503)'),'transient')
  assert.equal(classify('worker interrupted by signal'),'interrupted')
  assert.equal(classify('Stale or held assignment'),'interrupted','una pausa no es fatal')
  assert.equal(classify('plan-invalido'),'fatal')
})

function setup(t,{glm=['ok'],codex=['ok'],probes={}}={}){
  const dir=mkdtempSync(join(tmpdir(),'loop-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  cpSync(fileURLToPath(FIXTURES),dir,{recursive:true})
  const {repo}=simRepo()
  const server=simServer(dir)
  const inboxDir=join(dir,'inbox-state')
  const reservationRoot=join(dir,'reservas')
  mkdirSync(inboxDir,{mode:0o700});mkdirSync(reservationRoot,{mode:0o700})
  let clock=Date.parse('2026-12-21T12:00:00Z')
  const cfg={api:server.api,gh:server.gh,inboxDir,reservationRoot,repo,po:'imalvaroglez',actor:'astra-local',
    providers:scriptedProviders({glm,codex,probes}),dispatch:simDispatch(),now:()=>clock,sim:true}
  const events=kind=>readLedger(inboxDir).filter(e=>e.kind===kind)
  const state=()=>loadState(inboxDir)
  return {dir,server,cfg,repo,events,state,advance:ms=>{clock+=ms},labels:()=>JSON.parse(readFileSync(join(dir,'labels.json'),'utf8')),
    prs:()=>JSON.parse(readFileSync(join(dir,'prs.json'),'utf8')),outbox:()=>JSON.parse(readFileSync(join(dir,'outbox.json'),'utf8'))}
}

test('paso completo: detecta, acusa tras acreditar, reclama, despacha y registra siguiente acción',async t=>{
  const s=setup(t)
  const original=s.cfg.api.postComment.bind(s.cfg.api)
  s.cfg.api.postComment=async(n,body)=>{
    const saved=JSON.parse(readFileSync(join(s.cfg.inboxDir,'state.json'),'utf8'))
    const pending=Object.values(saved.mandates).find(m=>m.issue===n&&!m.ack)
    assert.ok(pending?.received,'recepción acreditada en estado durable antes del acuse público')
    return original(n,body)
  }
  await step(s.cfg)
  assert.ok(s.outbox().some(c=>c.issue===997&&/astra-acuse:alta:997:/.test(c.body)),'acuse con marcador de contrato')
  assert.ok(s.outbox().every(c=>c.body.includes('estado real:')&&c.body.includes('siguiente acción:')))
  assert.equal(s.labels()['997'].includes('status:en-progreso'),true,'reclamado a en-progreso')
  assert.ok(s.prs().some(p=>/#997\b/.test(p.body)),'PR draft del mandato despachado')
  assert.ok(s.events('despacho').some(e=>e.issue===997))
  assert.ok(s.events('siguiente-accion').some(e=>e.issue===997&&e.accion==='evaluacion-independiente'))
  assert.equal(Object.values(s.state().mandates).find(m=>m.issue===997).phase,'despachado')
  // relectura: nada duplicado
  const acks=s.outbox().length,prs=s.prs().length
  await step(s.cfg)
  assert.equal(s.outbox().length,acks)
  assert.equal(s.prs().length,prs)
  assert.equal(s.events('detectado').length,2) // sólo los dos mandatos iniciales
})

test('escritor activo: el cambio se entrega al titular sin duplicar rama ni tocar estado',async t=>{
  const s=setup(t)
  await step(s.cfg)
  const entrega=s.events('entrega-titular').find(e=>e.issue===903)
  assert.equal(entrega.via,'pr')
  assert.equal(entrega.pr,904)
  assert.deepEqual(s.labels()['903'],['status:testing','fin:F1'])
  assert.equal(s.prs().filter(p=>/#903\b/.test(p.body)).length,1,'sin PR nuevo para #903')
  assert.ok(s.outbox().some(c=>c.issue===903&&/astra-acuse:cambio:903:/.test(c.body)))
  assert.equal(Object.values(s.state().mandates).find(m=>m.issue===903&&m.kind==='cambio').phase,'entregado')
})

test('cuota agotada en un proveedor: cae al siguiente elegible',async t=>{
  const s=setup(t,{glm:['quota'],codex:['ok']})
  await step(s.cfg)
  assert.ok(s.events('impedimento').some(e=>e.causa==='quota'&&e.proveedor==='glm'))
  assert.ok(s.events('despacho').some(e=>e.issue===997&&e.proveedor==='codex'))
  assert.ok(s.state().providers.glm.until>s.cfg.now(),'enfriamiento registrado sin credenciales')
})

test('cuota agotada en ambos: impedimento recuperable sin promesa de ejecución',async t=>{
  const s=setup(t,{glm:['quota'],codex:['quota']})
  await step(s.cfg)
  const sinEjecutor=s.events('impedimento').filter(e=>e.causa==='sin-ejecutor')
  assert.ok(sinEjecutor.length>=1)
  assert.ok(sinEjecutor.every(e=>e.recuperable===true&&e.promesa===false))
  assert.equal(Object.values(s.state().mandates).find(m=>m.issue===997).phase,'pendiente')
  assert.equal(s.prs().length,1,'ningún PR nuevo')
  // el enfriamiento expira y el intento puede reanudarse sin intervención
  s.cfg.providers=scriptedProviders({glm:['ok'],codex:[]})
  s.advance(31*60000)
  await step(s.cfg)
  assert.ok(s.events('despacho').some(e=>e.issue===997&&e.proveedor==='glm'))
})

test('interrupción del trabajador: árbol preservado y reanudación en el paso siguiente',async t=>{
  const s=setup(t,{glm:['interrupted','ok'],codex:[]})
  await step(s.cfg)
  assert.ok(s.events('interrupcion').some(e=>e.issue===997&&e.recuperable===true))
  const devDir=join(s.cfg.reservationRoot,'development','997')
  assert.ok(existsSync(devDir))
  assert.ok(readdirSync(devDir).some(e=>/^[0-9a-f]{64}$/.test(e)),'worktree preservado')
  await step(s.cfg)
  assert.ok(s.events('reanudacion').some(e=>e.issue===997&&e.protocolo==='arbol-preservado-archivado'))
  assert.ok(readdirSync(devDir).some(e=>e.includes('.inspeccionado-')),'árbol conservado para inspección')
  assert.ok(s.events('despacho').some(e=>e.issue===997))
})

test('red caída: diagnóstico falla, estado recuperable, sin acciones',async t=>{
  const s=setup(t)
  s.server.control.failNetwork=true
  const result=await step(s.cfg)
  assert.equal(result.impediment,'diagnostico')
  const e=s.events('impedimento').at(-1)
  assert.equal(e.causa,'red-o-github')
  assert.equal(e.recuperable,true)
  assert.deepEqual(s.outbox(),[])
  assert.equal(s.prs().length,1)
})

test('equipo no disponible: impedimento visible y mandato pendiente',async t=>{
  const s=setup(t,{probes:{glm:'equipo no disponible (simulado)',codex:'autenticación ausente (simulado)'}})
  await step(s.cfg)
  const e=s.events('impedimento').find(x=>x.causa==='transitorio')
  assert.ok(e&&e.detalle.includes('equipo no disponible'),'causa visible en el registro')
  assert.equal(Object.values(s.state().mandates).find(m=>m.issue===997).phase,'pendiente')
})

test('PAUSE detiene acciones y no repite el registro de pausa',async t=>{
  const s=setup(t)
  writeFileSync(join(s.cfg.reservationRoot,'PAUSE'),'')
  assert.equal((await step(s.cfg)).paused,true)
  await step(s.cfg)
  assert.equal(s.events('pausa').length,1)
  assert.deepEqual(s.outbox(),[])
})

test('tres intentos equivalentes: aislamiento del mandato en inspección',async t=>{
  const s=setup(t,{glm:['quota','quota','quota'],codex:['quota','quota','quota']})
  for(let i=0;i<3;i++){await step(s.cfg);s.advance(31*60000)}
  await step(s.cfg)
  assert.equal(Object.values(s.state().mandates).find(m=>m.issue===997).phase,'inspeccion')
  assert.ok(s.events('impedimento').some(e=>e.causa==='intentos-agotados'&&e.recuperable===false))
})

test('lazo: parada segura entre pasos y pacing mínimo de 300 s fuera de simulación',async t=>{
  const s=setup(t)
  const slept=[]
  s.cfg.sleep=async ms=>{slept.push(ms)}
  s.cfg.stop=()=>true
  const result=await run(s.cfg)
  assert.equal(result.iterations,1,'la señal corta entre pasos, no durante uno')
  assert.deepEqual(slept,[])
  // fuera de simulación el intervalo se acota a >= 300 s aunque se pida menos
  let realStops=0
  const clamped={...s.cfg,sim:false,interval:1000,stop:()=>++realStops>1}
  await run(clamped)
  assert.deepEqual(slept,[300000])
  let simStops=0
  const simulated={...s.cfg,sim:true,interval:500,stop:()=>++simStops>1}
  await run(simulated)
  assert.deepEqual(slept,[300000,500])
})

test('H1: en la ruta cambio el contrato del trabajador es el texto del MANDATO, no el body',async t=>{
  const s=setup(t)
  s.server.register(996,'imalvaroglez','MANDATO\nprioridad: P1\naccion: atender la solicitud con el contrato vigente','2026-12-21T11:55:00Z')
  const contracts={}
  const original=s.cfg.dispatch
  s.cfg.dispatch=async(mandate,provider,cfg)=>{contracts[mandate.issue]??=mandate.contractBody;return original(mandate,provider,cfg)}
  await step(s.cfg)
  assert.equal(contracts[996],'MANDATO\nprioridad: P1\naccion: atender la solicitud con el contrato vigente')
  assert.ok(!String(contracts[996]).includes('Issue de tercero'),'el body de tercero nunca es el contrato')
  assert.ok(String(contracts[997]).includes('Contrato sintético'),'la alta sí usa el body del PO')
})

test('H3: reserva huérfana con PID muerto se archiva por protocolo y se reintenta',async t=>{
  const s=setup(t,{glm:['interrupted','ok'],codex:[]})
  await step(s.cfg)
  const dir=join(s.cfg.reservationRoot,'development','997')
  // un proceso matado (SIGKILL) no pasa por el finally que libera el lock
  writeFileSync(join(dir,'active'),JSON.stringify({pid:4000000,key:'x',path:dir}))
  await step(s.cfg)
  assert.ok(s.events('reanudacion').some(e=>e.issue===997&&e.protocolo==='reserva-huerfana-archivada'))
  assert.ok(s.events('despacho').some(e=>e.issue===997),'reintento exitoso tras archivar la huérfana')
  assert.equal(existsSync(join(dir,'active')),false,'lock huérfano retirado')
  // con PID vivo la reserva pertenece al titular y no se toca
  const st=s.state()
  const mandate=Object.values(st.mandates).find(m=>m.issue===997)
  mandate.phase='pendiente'
  saveState(s.cfg.inboxDir,st)
  writeFileSync(join(dir,'active'),JSON.stringify({pid:process.pid}))
  s.cfg.providers=scriptedProviders({glm:['ok'],codex:[]})
  await step(s.cfg)
  assert.ok(s.events('titular-activo-local').some(e=>e.issue===997),'reserva viva respeta al titular')
  assert.equal(existsSync(join(dir,'active')),true,'lock vivo intacto')
})

test('H4: «Stale or held assignment» es interrupción y no quema intentos',async t=>{
  const s=setup(t)
  s.cfg.dispatch=async()=>{throw Error('Stale or held assignment')}
  await step(s.cfg)
  await step(s.cfg)
  assert.equal(s.events('interrupcion').length,2,'registrada como interrupción recuperable')
  const mandate=Object.values(s.state().mandates).find(m=>m.issue===997)
  assert.equal(mandate.attempts,0,'la pausa no quema intentos')
  assert.equal(mandate.phase,'pendiente')
})

test('H5: el acuse no anuncia despacho con todos los proveedores en enfriamiento',async t=>{
  const s=setup(t,{glm:['quota'],codex:['quota']})
  await step(s.cfg) // agota la cuota de ambos: enfriamiento activo
  s.server.register(996,'imalvaroglez','MANDATO\nprioridad: P1\naccion: atender la solicitud','2026-12-21T11:55:00Z')
  await step(s.cfg)
  const ack=s.outbox().find(c=>c.issue===996)
  assert.ok(ack.body.includes('sin promesa de ejecución'),'usa el descargo de sin-ejecutor')
  assert.ok(!ack.body.includes('reclamar-y-despachar'),'no anuncia despacho sin ejecutor')
  assert.ok(ack.body.includes('reclamar-y-esperar-ejecutor'))
})

// #928: helpers de casos reales observados en la primera delegación.
import {execFileSync} from 'node:child_process'
const g=(repo,...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'})
const setIssue=(dir,issue)=>{
  const path=join(dir,'issues.json')
  const issues=JSON.parse(readFileSync(path,'utf8'))
  writeFileSync(path,JSON.stringify([...issues.filter(i=>i.number!==issue.number),issue],null,2))
}
const setComments=(dir,comments)=>writeFileSync(join(dir,'comments.json'),JSON.stringify(comments,null,2))
const mandato=(id,issue,accion)=>({id,issue,user:{login:'imalvaroglez'},created_at:'2026-12-21T19:26:50Z',
  body:'MANDATO\nprioridad: P1\naccion: '+accion})

test('#928: historia en progreso sin escritor con candidato previo se recupera y se despacha sobre su rama',async t=>{
  const s=setup(t)
  g(s.repo,'checkout','-qb','codex/923-partners')
  writeFileSync(join(s.repo,'sim','entrega.txt'),'candidato previo\n')
  g(s.repo,'-c','user.name=t','-c','user.email=t@sim.invalid','commit','-qam','candidato previo de Codex')
  const candidateSha=g(s.repo,'rev-parse','HEAD').trim()
  g(s.repo,'checkout','-q','@{-1}') // rama base del simRepo (main o master según el runner)
  setIssue(s.dir,{number:923,title:'[sintético] Partners',state:'open',user:{login:'imalvaroglez'},
    labels:[{name:'status:en-progreso'}],created_at:'2026-12-20T10:00:00Z',body:'contrato'})
  setComments(s.dir,[mandato(601,923,'continuar la entrega sobre la rama existente')])
  let captured=null
  s.cfg.dispatch=async(m,p,c)=>{captured={base:m.base,repo:c.repo};return {sha:'b'.repeat(40),pr:'sim-pr-923'}}
  await step(s.cfg)
  const rec=s.events('recuperado').find(e=>e.issue===923)
  assert.ok(rec,'registro recuperado en ledger')
  assert.equal(rec.rama,'codex/923-partners')
  assert.equal(rec.sha,candidateSha)
  assert.ok(captured,'despacho real ocurrió en el mismo paso')
  assert.equal(captured.base.branch,'codex/923-partners')
  assert.equal(captured.base.sha,candidateSha)
  assert.equal(captured.repo,s.cfg.repo)
  const m923=Object.values(s.state().mandates).find(m=>m.issue===923)
  assert.equal(m923.phase,'despachado','mandato despachado')
  assert.ok(!s.events('reclamado').some(e=>e.issue===923),'la issue en progreso no se vuelve a reclamar')
})

test('#928: en progreso sin candidato queda en inspección con causa clara',async t=>{
  const s=setup(t)
  setIssue(s.dir,{number:930,title:'[sintético] sin candidato',state:'open',user:{login:'imalvaroglez'},
    labels:[{name:'status:en-progreso'}],created_at:'2026-12-20T10:00:00Z',body:'contrato'})
  setComments(s.dir,[mandato(602,930,'continuar sin rama previa')])
  await step(s.cfg)
  const m=Object.values(s.state().mandates).find(m=>m.issue===930)
  assert.equal(m.phase,'inspeccion')
  assert.ok(s.events('impedimento').some(e=>e.issue===930&&/sin-escritor-con-estado-status:en-progreso/.test(e.causa)))
})

test('#928: preflight antes de reclamar — sin cobertura el acuse no anuncia reclamo y la issue no se mueve',async t=>{
  const s=setup(t,{probes:{glm:'sin-cobertura-confirmada (simulado)',codex:'sin cobertura (simulado)'}})
  const before=JSON.stringify(s.labels())
  await step(s.cfg)
  const ackBody=s.outbox().find(c=>/astra-acuse:alta:997:/.test(c.body))?.body??''
  assert.match(ackBody,/reclamar-y-esperar-ejecutor/)
  assert.match(ackBody,/sin promesa de ejecución/)
  assert.ok(s.events('impedimento').some(e=>e.issue===997&&e.causa==='sin-ejecutor'),'impedimento sin-ejecutor')
  assert.equal(JSON.stringify(s.labels()),before,'la issue sigue por-iniciar: no se reclamó sin ejecutor')
})

test('#928: un mandato ya pendiente en estado también recupera su candidato antes de despachar',async t=>{
  const s=setup(t)
  g(s.repo,'checkout','-qb','codex/923-partners')
  writeFileSync(join(s.repo,'sim','entrega.txt'),'candidato previo\n')
  g(s.repo,'-c','user.name=t','-c','user.email=t@sim.invalid','commit','-qam','candidato previo')
  g(s.repo,'checkout','-q','@{-1}')
  setIssue(s.dir,{number:923,title:'[sintético] Partners',state:'open',user:{login:'imalvaroglez'},
    labels:[{name:'status:en-progreso'}],created_at:'2026-12-20T10:00:00Z',body:'contrato'})
  // el mandato ya fue recibido en un paso anterior (sin comentario nuevo que
  // re-detecte): está en estado, fase pendiente, sin base
  const state=loadState(s.cfg.inboxDir)
  state.mandates['alta:923:preexistente']={key:'alta:923:preexistente',kind:'alta',issue:923,
    contract:'preexistente',created_at:'2026-12-21T19:26:50Z',
    received:1,ack:{commentId:1},attempts:0,phase:'pendiente'}
  saveState(s.cfg.inboxDir,state)
  const captured=[]
  s.cfg.dispatch=async(m,p,c)=>{captured.push({issue:m.issue,base:m.base});return {sha:'c'.repeat(40),pr:'sim-pr'}}
  await step(s.cfg)
  const disp923=captured.find(d=>d.issue===923)
  assert.ok(disp923,'despacho ocurrió para #923')
  assert.equal(disp923.base?.branch,'codex/923-partners','el trabajador continúa sobre la rama de Codex')
  assert.ok(s.events('recuperado').some(e=>e.issue===923))
})
