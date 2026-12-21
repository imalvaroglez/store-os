import {readFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {test} from 'node:test'
import assert from 'node:assert/strict'

const workflow=readFileSync(new URL('../../.github/workflows/ci.yml',import.meta.url),'utf8')
test('delivery tests run in validation without requiring a deployment',()=>{
  const select=workflow.split('  env-select:')[1].split('  build-test:')[0]
  assert.match(select,/node --test docs\/delivery\/\*\.test\.mjs/)
  assert.match(select,/git diff .*docs\/delivery\//)
})
test('runtime changes retain both gates even with agent configuration changes',()=>{
  const block=workflow.split('          app_changed=false')[1].split('          done <')[0]
  for(const [files,expected] of [
    ['.codex/agents/store-os-explorer.toml','false false'],
    ['.codex/agents/store-os-explorer.toml\nsrc/app.tsx','true true'],
    ['scripts/rules-test-manifest.mjs','true false'],
    ['scripts/rules-test-manifest.test.mjs\nsrc/lib/orders.ts','true true'],
    ['.github/workflows/ci.yml','false false'],
    ['.github/workflows/ci.yml\nsrc/lib/orders.ts','true true']
  ]){
    const script='app_changed=false'+block+'done <<< "$FILES"\necho "$app_changed $deploy_changed"'
    assert.equal(execFileSync('bash',['-c',script],{encoding:'utf8',env:{FILES:files,EVENT_NAME:'push',REF_NAME:'main'}}).trim(),expected)
  }
})
