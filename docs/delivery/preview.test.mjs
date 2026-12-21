import assert from 'node:assert/strict'
import test from 'node:test'
import {readFileSync} from 'node:fs'
import {checkReturn,checkGross,fixtureAnchors} from './preview.mjs'

test('return requires original URL with state and theme intact',()=>{
  const url='http://127.0.0.1/preview.html?state=partial&theme=Paper'
  checkReturn(url,url)
  for(const other of ['/another','/preview.html','/preview.html?state=partial&theme=Lujo'])
    assert.throws(()=>checkReturn(url,new URL(other,url).href))
})
test('a different gross sale cannot hide behind a matching net value',()=>{
  checkGross('VENTA BRUTA\n$4,000.00\nNETO\n$4,000.00')
  assert.throws(()=>checkGross('VENTA BRUTA\n$14,000.00\nNETO\n$4,000.00'))
})
test('a renamed fixture anchor fails loudly instead of truncating the entry',()=>{
  const real=readFileSync(new URL('./cases.fixture',import.meta.url),'utf8')
  fixtureAnchors(real)
  assert.throws(()=>fixtureAnchors(real.replace(' mocks.activeStore.ownerUid=',' mocks.renamed=')),/mocks\.activeStore\.ownerUid=/)
  assert.throws(()=>fixtureAnchors(real.replace(' render(',' rendered(')),/ render\(/)
})
