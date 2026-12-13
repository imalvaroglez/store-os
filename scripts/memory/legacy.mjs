// Exercise the installed implementation in separate processes on synthetic data.
import { fork } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const { KnowledgeGraphManager } = await import(process.argv[2])
if (process.send) {
  const graph = new KnowledgeGraphManager(process.argv[3])
  const initial = await graph.openNodes(['resource'])
  process.send(initial.entities[0].observations.length)
  process.once('message', async () => {
    await graph.addObservations([{ entityName: 'resource', contents: [process.argv[4]] }])
    process.disconnect()
  })
} else {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-'))
  try {
    const file = join(dir, 'synthetic.jsonl')
    const graph = new KnowledgeGraphManager(file)
    await graph.createEntities([{ name: 'resource', entityType: 'lease', observations: [] }])
    const children = ['a', 'b'].map(id =>
      fork(fileURLToPath(import.meta.url), [process.argv[2], file, id]))
    await Promise.all(children.map(child => new Promise((resolve, reject) => {
      child.once('message', n => { assert.equal(n, 0); resolve() })
      child.once('exit', () => reject(new Error('unexpected exit')))
    })))
    await Promise.all(children.map(child => new Promise(resolve => {
      child.once('exit', code => { assert.equal(code, 0); resolve() })
      child.send('write')
    })))
    const final = await graph.openNodes(['resource'])
    assert.deepEqual(final.entities[0].observations.sort(), ['a', 'b'])
    console.log('Both read empty, both claims persisted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
