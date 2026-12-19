import {createHash} from 'node:crypto'
import {readFileSync, realpathSync} from 'node:fs'
import {dirname, resolve, sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'

export const contract = JSON.parse(readFileSync(new URL('./903.json',import.meta.url),'utf8'))
export function check(sha, report, getImage) {
  assert.match(sha,/^[0-9a-f]{40}$/)
  assert.equal(report.sha,sha)
  assert.equal(report.contract,contract.id)
  const pending = new Set()
  for (const state of Object.keys(contract.states))
    for (const width of contract.widths)
      for (const theme of contract.themes) pending.add([state,width,theme].join('/'))
  const total = pending.size
  const actuals = new Set()
  for (const row of report.rows) {
    const key = [row.state,row.width,row.theme].join('/')
    assert.ok(pending.delete(key), 'Duplicate or unexpected: '+key)
    assert.equal(row.decision,row.state==='partial'?contract.partialDecision:contract.decision)
    assert.equal(row.referenceHash,contract.historicalReferences[key],key+' reference mismatch')
    for (const field of ['structure','task','finance','visual'])
      assert.equal(row[field],true,key+' '+field)
    const paths = ['reference','actual','diff'].map(field=>getImage(row[field],row.width,field==='reference'?row.referenceHash:null))
    assert.equal(new Set(paths).size,3,key+' reused evidence')
    assert.ok(!actuals.has(paths[1]),key+' reused capture')
    actuals.add(paths[1])
  }
  assert.equal(pending.size,0,'Missing: '+[...pending].join(', '))
  return total
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [sha,file] = process.argv.slice(2)
  const root = dirname(realpathSync(file))
  const total = check(sha,JSON.parse(readFileSync(file,'utf8')),(path,width,hash)=>{
    const full = realpathSync(resolve(root,path))
    assert.ok(full.startsWith(root+sep))
    const data = readFileSync(full)
    if(hash) assert.equal(createHash('sha256').update(data).digest('hex'),hash)
    assert.equal(data.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
    assert.equal(data.toString('ascii',12,16),'IHDR')
    assert.equal(data.readUInt32BE(16),width)
    assert.ok(data.readUInt32BE(20)>0)
    return full
  })
  console.log(total+' evidence sets present. Independent content review required.')
}
