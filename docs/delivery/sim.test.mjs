import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync,readdirSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {runDemo} from './sim.mjs'
import {loadState,readLedger} from './inbox.mjs'

test('demo extremo a extremo en simulación: registro → detectar → acusar → reclamar → siguiente acción → recuperar → continuar → evaluación → elegibilidad simulada',async t=>{
  const previous=process.env.STORE_OS_INBOX_SIM
  process.env.STORE_OS_INBOX_SIM='1'
  const report=await runDemo()
  if(previous===undefined)delete process.env.STORE_OS_INBOX_SIM;else process.env.STORE_OS_INBOX_SIM=previous
  const {dirs}=report
  t.after(()=>{for(const d of Object.values(dirs))rmSync(d,{recursive:true,force:true})})

  assert.deepEqual(report.etapas,['registrado','detectado-acusado-reclamado-interrumpido','recuperado-continuado-despachado',
    'evaluado-elegibilidad-simulada','cuota-agotada-ambos-recuperable','red-caida-recuperable','equipo-no-disponible-visible','pausa-respetada'])
  assert.equal(report.publicaciones,0,'la simulación nunca publica')
  assert.equal(report.intervencionesPO,0,'objetivo cero intervenciones entre etapas')

  // Acuses verificables: marcador único, versión del contrato y estado real.
  assert.ok(report.acks.length>=3,'un acuse por mandato (alta, cambio, cambio posterior)')
  const markers=new Set()
  for(const a of report.acks){
    assert.ok(a.marcador&&!markers.has(a.marcador),'marcador idempotente por contrato')
    markers.add(a.marcador)
    assert.match(a.contrato,/^contrato: #\d+@[0-9a-f]{8}$/)
  }
  assert.ok(report.metricas.registroAAcuseMs.every(ms=>ms>0),'métrica registro→acuse registrada')

  const events=readLedger(join(dirs.inboxDir))
  const kinds=e=>events.filter(x=>x.kind===e)
  assert.ok(kinds('reanudacion').some(e=>e.protocolo==='arbol-preservado-archivado'))
  assert.ok(kinds('evaluacion').some(e=>e.dictamen==='clear'&&e.independiente===true))
  const elegibilidad=kinds('elegibilidad-simulada').at(-1)
  assert.equal(elegibilidad.publicado,false)
  assert.equal(elegibilidad.accion,'check-hold-and-readiness','elegibilidad según next.mjs, sin fusión')

  // Impedimentos visibles y recuperables, sin prometer ejecución.
  const causas=report.impedimentos.map(i=>i.causa)
  for(const causa of ['quota','sin-ejecutor','red-o-github','transitorio'])assert.ok(causas.includes(causa),causa)
  assert.ok(report.impedimentos.every(i=>i.recuperable!==false||i.causa==='fatal'))
  const sinEjecutor=report.impedimentos.filter(i=>i.causa==='sin-ejecutor')
  assert.ok(sinEjecutor.length>=1&&sinEjecutor.every(i=>i.promesa===false))

  // El mandato sin ejecutor queda pendiente y visible, no prometido.
  assert.ok(report.metricas.mandatosPendientes>=1)
  const state=loadState(join(dirs.inboxDir))
  assert.equal(state.rejected['comentario:502'].reason,'autor-no-autorizado','MANDATO de tercero rechazado')
  assert.ok(Object.values(state.mandates).some(m=>m.issue===996&&m.phase==='pendiente'))

  // Nada de publicación: #903 conservó su único PR y nadie fusionó nada.
  const prs=JSON.parse(readFileSync(join(dirs.server,'prs.json'),'utf8'))
  assert.equal(prs.filter(p=>/#903\b/.test(p.body)).length,1)
  assert.ok(prs.filter(p=>/#997\b/.test(p.body)).every(p=>p.draft===true))
  assert.ok(readdirSync(join(dirs.reservationRoot,'development','997')).some(e=>e.includes('.inspeccionado-')),
    'evidencia de la interrupción conservada')
})
