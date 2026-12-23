import test from 'node:test'
import assert from 'node:assert/strict'
import { installCompaction } from '../compaction.js'

function setup() {
  const hooks = {}
  const original = (_model, _context, options) => options
  const runtime = Object.create({streamSimple:original})
  const model = {provider:"openai-codex", api:"openai-codex-responses"}
  const signal = new AbortController().signal
  const options = {signal, cacheRetention:"none", transport:"auto", sessionId:"route"}
  let aborts=0
  const ctx = {model, modelRegistry:{runtime},abort(){aborts++},ui:{notify(){}}}
  const handler = installCompaction({on:(name,cb)=>{hooks[name]=cb}},()=>true)
  const start = () => hooks.session_before_compact({signal,reason:"threshold"},ctx)
  return {hooks, ctx, original, runtime, model, signal, options, handler, start, aborts:()=>aborts}
}

test("only the active Codex compaction changes transport, including split summaries",()=>{
  const {runtime,start,hooks,model,options,original}=setup()
  start()
  const other={...options,signal:new AbortController().signal}
  assert.equal(runtime.streamSimple(model,{},other),other)
  const cached={...options,cacheRetention:"short"}
  assert.equal(runtime.streamSimple(model,{},cached),cached)
  assert.equal(runtime.streamSimple({...model,provider:"other"},{},options),options)
  for(let i=0;i<3;i++) assert.deepEqual(runtime.streamSimple(model,{},options),{...options,transport:"sse"})
  assert.equal(options.transport,"auto")
  hooks.session_compact()
  assert.equal(runtime.streamSimple,original)
  assert.equal(Object.hasOwn(runtime,"streamSimple"),false)
})

test("only automatic failures pause, cancellation and manual failure leave chat alone",()=>{
  for(const [reason,aborted,expected] of [["threshold",false,1],["overflow",false,1],["manual",false,0],["threshold",true,0]]) {
    const {runtime,start,hooks,ctx,original,aborts}=setup()
    start()
    hooks.session_compact_failed({reason,aborted},ctx)
    assert.equal(aborts(),expected)
    assert.equal(runtime.streamSimple,original)
  }
})

test("session shutdown cleans up and never overwrites another extension",()=>{
  const {runtime,start,hooks,model,options,original}=setup()
  start()
  hooks.session_shutdown()
  assert.equal(runtime.streamSimple,original)
  start()
  const previous=runtime.streamSimple
  const other=(...args)=>previous(...args)
  runtime.streamSimple=other
  hooks.session_shutdown()
  assert.equal(runtime.streamSimple,other)
  assert.equal(other(model,{},options),options)
})

