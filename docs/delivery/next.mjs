// Read-only routing. Never infer authorization from labels or check names.
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'

export function route(pr, checks) {
  if (pr.mergeable === false) return 'resolve-conflict'
  if (pr.mergeable !== true) return 'verify-mergeability'
  const current = checks.filter(c => c.head_sha === pr.head.sha)
  if (!current.some(c => c.name === 'ci-required' && c.app?.slug === 'github-actions' && c.conclusion === 'success')
      || current.some(c => !['success','skipped','neutral'].includes(c.conclusion))) return 'inspect-ci'
  if (!pr.draft && pr.mergeable_state !== 'clean') return 'inspect-protection'
  if (pr.number === 904) return 'compare-903'
  if (pr.draft) return 'check-hold-and-readiness'
  return 'verify-independent-evidence'
}

const actions = {'por-iniciar':'check-contract','en-progreso':'continue','testing':'evaluate',
  'por-liberar':'revalidate','bloqueado':'check-dependency','pendientes':'preserve',
  'done':'verify-completion','cancelado':'preserve'}
export function inventory(items, prs, baseline) {
  const issues = items.filter(i=>!i.pull_request).map(i=>{
    const states=i.labels.map(l=>l.name).filter(l=>l.startsWith('status:')).map(l=>l.slice(7))
    const status=states.join(',')
    const action=states.length===1 && Object.hasOwn(actions,status) ? actions[status] : 'repair-status'
    return {number:i.number,status,action,atCut:baseline.issues[status]?.includes(i.number)??false}
  })
  return {issues,prs,departed:baseline.openPRs.filter(p=>!prs.some(r=>r.number===p.pr)).map(p=>p.pr)}
}

function api(path,pages=false) {
  return JSON.parse(execFileSync('gh',['api','repos/imalvaroglez/store-os/'+path,...(pages?['--paginate','--slurp']:[])],
    {encoding:'utf8',maxBuffer:64*1024*1024,timeout:60000}))
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const baseline=JSON.parse(readFileSync(new URL('migration.json',import.meta.url)))
  const items=api('issues?state=open&per_page=100',true).flat()
  const prs=items.filter(i=>i.pull_request).map(({number})=>{
    try {
      let pr=api('pulls/'+number)
      const sha=pr.head.sha
      const runs=api('commits/'+sha+'/check-runs?per_page=100',true).flatMap(page=>page.check_runs)
      if (pr.mergeable == null) pr=api("pulls/"+number)
      if (pr.head.sha !== sha) return {number,action:"refresh"}
      return {number,sha,base:pr.base.sha,branch:pr.head.ref,draft:pr.draft,
        action:pr.state==='open'?route(pr,runs):'refresh',atCut:baseline.openPRs.some(p=>p.pr===number)}
    } catch {
      process.exitCode=1
      return {number,action:'incomplete-read'}
    }
  })
  console.log(JSON.stringify({observedAt:new Date().toISOString(),...inventory(items,prs,baseline)},null,2))
}
