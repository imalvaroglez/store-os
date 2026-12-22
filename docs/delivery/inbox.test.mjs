import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {detect,fields,ack,claim,writerOf,loadState,saveState,appendLedger,readLedger,inboxDir} from './inbox.mjs'

const PO='imalvaroglez'
const issue=(n,body,labels=['status:por-iniciar'],login=PO,created='2026-12-21T10:00:00Z')=>
  ({number:n,title:'t'+n,body,state:'open',user:{login},labels:labels.map(name=>({name})),created_at:created})
const poIssue=(n,body,labels,created)=>issue(n,body,labels,PO,created)
const comment=(id,issue,login,body,created='2026-12-21T11:00:00Z')=>
  ({id,issue,user:{login:login},body,created_at:created})
const fresh=()=>({mandates:{},rejected:{}})

test('campos estructurados del encabezado MANDATO',()=>{
  assert.deepEqual(fields('MANDATO\nprioridad: P1\naccion: corregir X\nchiste: ignorado\nsin formato'),{prioridad:'P1',accion:'corregir X'})
  assert.deepEqual(fields('MANDATO'),{})
})

test('detecta alta nueva del PO y no duplica en relecturas',()=>{
  const state=fresh()
  const first=detect([poIssue(997,'contrato v1')],[],state,{po:PO})
  assert.equal(first.length,1)
  assert.equal(first[0].kind,'alta')
  assert.equal(first[0].contract.length,64)
  assert.deepEqual(detect([poIssue(997,'contrato v1')],[],state,{po:PO}),[])
  // el PO edita el cuerpo: nueva versión del contrato, no duplicado del anterior
  const edited=detect([poIssue(997,'contrato v2')],[],state,{po:PO})
  assert.equal(edited.length,1)
  assert.notEqual(edited[0].contract,first[0].contract)
})

test('entrada no autorizada y no canónica se rechaza de forma estable',()=>{
  const state=fresh()
  const issues=[issue(996,'de tercero',['status:por-iniciar'],'colaborador-x'),poIssue(995,'sin estado',[]),poIssue(994,'dos estados',['status:testing','status:por-iniciar'])]
  const comments=[comment(502,996,'colaborador-x','MANDATO\nprioridad: P0'),comment(503,996,PO,'comentario sin encabezado')]
  assert.deepEqual(detect(issues,comments,state,{po:PO}),[])
  assert.equal(state.rejected['comentario:502'].reason,'autor-no-autorizado')
  assert.equal(state.rejected['alta:995'].reason,'estado-no-canonico')
  assert.equal(state.rejected['alta:994'].reason,'estado-no-canonico')
  detect(issues,comments,state,{po:PO}) // relectura: sin cambios
  assert.deepEqual(Object.keys(state.rejected).sort(),['alta:994','alta:995','comentario:502'])
})

test('cambio urgente sobre historia existente via MANDATO del PO',()=>{
  const state=fresh()
  const found=detect([poIssue(903,'contrato',['status:testing'])],
    [comment(501,903,PO,'MANDATO\nprioridad: P1\naccion: corregir Sankey')],state,{po:PO})
  assert.equal(found.length,1)
  assert.equal(found[0].kind,'cambio')
  assert.equal(found[0].fields.prioridad,'P1')
  // el PO edita su MANDATO: nueva versión por hash del comentario
  const edited=detect([poIssue(903,'contrato',['status:testing'])],
    [comment(501,903,PO,'MANDATO\nprioridad: P0')],state,{po:PO})
  assert.equal(edited.length,1)
  assert.equal(edited[0].fields.prioridad,'P0')
})

test('cambio de mandato por edición del cuerpo de una historia en curso',()=>{
  const state=fresh()
  // primera lectura de una historia ya en curso: línea base, sin emisión
  assert.deepEqual(detect([poIssue(913,'contrato base',['status:en-progreso'])],[],state,{po:PO}),[])
  // el PO añade política al cuerpo: cambio detectado con el texto del cuerpo
  const edited=detect([poIssue(913,'contrato base\n## Política de consumo sostenible',['status:en-progreso'])],[],state,{po:PO})
  assert.equal(edited.length,1)
  assert.equal(edited[0].kind,'cambio')
  assert.equal(edited[0].text,'contrato base\n## Política de consumo sostenible')
  // relectura sin cambios: sin duplicados
  assert.deepEqual(detect([poIssue(913,'contrato base\n## Política de consumo sostenible',['status:en-progreso'])],[],state,{po:PO}),[])
  // cambio de cuerpo en por-iniciar: lo cubre el alta, sin duplicar cambio-body
  const alta=fresh()
  detect([poIssue(912,'v1')],[],alta,{po:PO})
  assert.equal(detect([poIssue(912,'v2')],[],alta,{po:PO}).filter(m=>m.key.startsWith('cambio-body')).length,0)
})

test('una épica no es despachable: se rechaza de forma estable',()=>{
  const state=fresh()
  const epicas=[poIssue(423,'épica empaques',['status:por-iniciar','epica']),poIssue(628,'épica cierre',['status:por-iniciar','epica'])]
  assert.deepEqual(detect(epicas,[],state,{po:PO}),[])
  assert.equal(state.rejected['alta:423'].reason,'epica-no-despachable')
  assert.equal(state.rejected['alta:628'].reason,'epica-no-despachable')
  detect(epicas,[],state,{po:PO})
  assert.deepEqual(Object.keys(state.rejected).sort(),['alta:423','alta:628'])
})

test('acuse acredita recepción antes de publicar y es idempotente',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'inbox-ack-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const order=[]
  const mandate=detect([poIssue(997,'c1')],[],fresh(),{po:PO})[0]
  const state={mandates:{[mandate.key]:mandate},rejected:{}}
  const api={
    commentsOf:async()=>[],
    postComment:async(n,body)=>{
      order.push('post')
      assert.ok(mandate.received,'acreditó recepción antes de publicar')
      assert.ok(existsSync(join(dir,'state.json')),'persistió el estado antes de publicar')
      assert.match(body,/contrato: #997@[0-9a-f]{8}/)
      assert.match(body,/estado real: pendiente/)
      assert.match(body,/astra-acuse:/)
      return {id:7,html_url:'https://example/7'}
    }}
  saveState(dir,state)
  await ack(mandate,{api,state,actor:'astra-local',action:'x',estado:'pendiente',
    now:Date.parse('2026-12-21T12:00:00Z'),persist:()=>saveState(dir,state)})
  assert.deepEqual(order,['post'])
  assert.equal(mandate.metrics.registroAAcuseMs,Date.parse('2026-12-21T12:00:00Z')-Date.parse('2026-12-21T10:00:00Z'))
  await ack(mandate,{api,state,actor:'astra-local',action:'x',estado:'pendiente',persist:()=>{}})
  assert.deepEqual(order,['post']) // no re-publica
})

test('acuse reutiliza un comentario previo con el mismo marcador',async()=>{
  const mandate=detect([poIssue(997,'c1')],[],fresh(),{po:PO})[0]
  const state={mandates:{[mandate.key]:mandate},rejected:{}}
  let posts=0
  const api={commentsOf:async()=>[{id:9,user:{login:'astra-local'},body:'previo astra-acuse:'+mandate.key}],
    postComment:async()=>{posts++;return {id:99,html_url:'x'}}}
  await ack(mandate,{api,state,actor:'astra-local',action:'a',estado:'e',now:1})
  assert.equal(posts,0)
  assert.equal(mandate.ack.commentId,9)
})

test('claim usa la transición canónica y es idempotente',async()=>{
  const labels={997:['status:por-iniciar','fin:F0']}
  const gh={getIssueLabels:async n=>[...labels[n]],replaceLabels:async(n,names)=>{labels[n]=names}}
  const first=await claim(997,{gh})
  assert.equal(first.changed,true)
  assert.deepEqual(labels[997],['fin:F0','status:en-progreso'])
  assert.equal((await claim(997,{gh})).changed,false)
})

test('escritor activo: reserva viva, evidencia, árbol preservado o PR',t=>{
  const root=mkdtempSync(join(tmpdir(),'inbox-w-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir=join(root,'development','7')
  const write=(name,data)=>{mkdirSync(dir,{recursive:true});writeFileSync(join(dir,name),data)}
  write('active',JSON.stringify({pid:process.pid}))
  assert.equal(writerOf(7,{root}).via,'reserva')
  rmSync(join(dir,'active'))
  write('dead',JSON.stringify({pid:4000000}))
  write('evid.json','{}')
  assert.equal(writerOf(7,{root}).via,'evidencia')
  rmSync(join(dir,'evid.json'))
  write('a'.repeat(64),'')
  assert.equal(writerOf(7,{root}).via,'worktree-preservado')
  assert.deepEqual(writerOf(8,{pulls:[{number:4,state:'open',title:'x',body:'Refs #8',head:{ref:'b'}}],root}),{via:'pr',pr:4,branch:'b'})
  assert.equal(writerOf(9,{root}),null)
})

test('estado durable y ledger append-only',t=>{
  const dir=inboxDir(join(tmpdir(),'inbox-state-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const state=fresh()
  detect([poIssue(997,'c')],[],state,{po:PO})
  saveState(dir,state)
  const key=Object.keys(state.mandates)[0]
  assert.equal(loadState(dir).mandates[key].contract,state.mandates[key].contract)
  appendLedger(dir,{kind:'prueba'})
  appendLedger(dir,{kind:'otra',dato:1})
  const events=readLedger(dir)
  assert.deepEqual(events.map(e=>e.kind),['prueba','otra'])
  assert.equal(events[1].dato,1)
  assert.ok(events[0].ts)
})
