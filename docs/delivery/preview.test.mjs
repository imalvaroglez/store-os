import assert from 'node:assert/strict'
import test from 'node:test'
import {checkReturn,checkGross} from './preview.mjs'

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
