import test from 'node:test'
import assert from 'node:assert/strict'
import {cpSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {step,run,classify} from './loop.mjs'
import {loadState,readLedger} from './inbox.mjs'
import {simServer,simRepo,scriptedProviders,simDispatch,FIXTURES} from './sim.mjs'

test('clasificación: cuota, transitorio, interrupción, fatal',()=>{
  assert.equal(classify('quota exceeded for the GLM plan'),'quota')
  assert.equal(classify('429 rate limit exceeded'),'quota')
  assert.equal(classify('Error: payment required 402'),'quota')
  assert.equal(classify('ETIMEDOUT after 30s'),'transient')
  assert.equal(classify('network error: connection reset by peer'),'transient')
  assert.equal(classify('temporarily unavailable (503)'),'transient')
  assert.equal(classify('worker interrupted by signal'),'interrupted')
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
  return {dir,server,cfg,events,state,advance:ms=>{clock+=ms},labels:()=>JSON.parse(readFileSync(join(dir,'labels.json'),'utf8')),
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
