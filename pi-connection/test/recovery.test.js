import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { networkFailure } from "../network.js"
import { installRecovery } from "../recovery.js"

const base=homedir()+"/.pi/agent/install"
const ver=readFileSync(base+"/current-version","utf8").trim()
const {AssistantMessageEventStream:Stream}=await import(base+"/releases/"+ver+
  "/node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js")
const model={api:"openai-codex-responses",provider:"openai-codex"}
const opts={sessionId:"test",signal:new AbortController().signal}
function create(attempt,wait) {
  const times=[],ui=[]
  let calls=0
  function original(m,c,o) {
    const stream=new Stream()
    queueMicrotask(async()=>{
      const why=await attempt(++calls,stream,o)
      if (why) stream.push({type:"error",reason:"error",error:{stopReason:"error",errorMessage:why}})
      else stream.push({type:"done",reason:"stop",message:{stopReason:"stop"}})
      stream.end()
    })
    return stream
  }
  const runtime={streamSimple:original}
  const ctx={modelRegistry:{runtime},mode:"tui",ui:{
    setStatus:(key,text)=>ui.push(text),setWorkingMessage:text=>ui.push(text)}}
  const recovery=installRecovery(ctx,"test",{wait(ms,signal){times.push(ms);return wait?.(signal)}},
    {beforeRequest(){},observe(){}})
  return {times,ui,runtime,original,recovery}
}
test("network-only classifier excludes authentication, protocol and billing errors",()=>{
  for (const msg of ["ECONNRESET","fetch failed: connect ETIMEDOUT","WebSocket closed 1006",
      "OpenAI Responses stream ended before a terminal response event","UND_ERR_SOCKET",
      "WebSocket idle timeout after 300000ms","Codex SSE response headers timed out after 5000ms"])
    assert.equal(networkFailure(msg),true,msg)
  for(const msg of ["HTTP 429 rate limit","Invalid token","WebSocket closed 1008","Invalid JSON",
      "fetch failed: self-signed certificate","context length exceeded","server overloaded","Request was aborted"])
    assert.equal(networkFailure(msg),false,msg)
})
test("long outage is one stream; no failed preview, repeated start or exponential overflow",async()=>{
  const {runtime,times,ui,recovery}=create((i,s)=>{
    s.push({type:"start",partial:{content:[]}})
    s.push({type:"toolcall_start",id:i})
    return i<=8?"read ECONNRESET":undefined
  })
  const result=runtime.streamSimple(model,{},opts)
  const events=[]
  for await (const event of result) events.push(event)
  assert.deepEqual(events.map(e=>e.type),["start","toolcall_start","done"])
  assert.equal(events[1].id,9)
  assert.deepEqual(times,[5000,10000,20000,40000,60000,60000,60000,60000])
  assert.deepEqual(recovery.counts,{chat:8,compact:0})
  assert.equal((await result.result()).stopReason,"stop")
  assert.equal(ui.at(-1),undefined)
  recovery.dispose()
})
test("HTTP errors stay visible, including an upstream error containing network words",async()=>{
  const {runtime,times,recovery}=create(async (i,s,options)=>{
    if(i===1) await options.fetch()
    return i===1?"fetch failed":""
  })
  const result=runtime.streamSimple(model,{},{...opts,fetch:async()=>({status:403})})
  assert.equal((await result.result()).stopReason,"error")
  assert.deepEqual(times,[])
  recovery.dispose()
})
test("dispose cancels sleep and leaves unrelated runtime wrappers intact",async()=>{
  let entered
  const waiting=new Promise(r=>entered=r)
  const {runtime,recovery,ui}=create(()=>"fetch failed",signal=>new Promise((_,reject)=>{
    signal.addEventListener("abort",()=>reject(signal.reason),{once:true})
    entered()
  }))
  const result=runtime.streamSimple(model,{},opts)
  await waiting
  const old=runtime.streamSimple
  const external=(...args)=>old.apply(runtime,args)
  runtime.streamSimple=external
  recovery.dispose()
  assert.equal((await result.result()).stopReason,"aborted")
  assert.equal(runtime.streamSimple,external)
  assert.equal(ui.at(-1),undefined)
})
test("cache warming and independent reviewer sessions bypass foreground retry",async()=>{
  const {runtime,recovery,times,original}=create(()=>"fetch failed")
  for (const [m,o] of [[model,{...opts,disableContinuation:true}],[model,{...opts,sessionId:"other"}],
    [model,{...opts,sessionId:"auto-review:test"}]]) {
    const result=runtime.streamSimple(m,{},o)
    assert.equal((await result.result()).stopReason,"error")
  }
  assert.deepEqual(times,[])
  recovery.dispose()
  assert.equal(runtime.streamSimple,original)
})

test("a non-Codex summary can recover without changing its transport",async()=>{
  const controller=new AbortController()
  const {runtime,times,recovery}=create((n,s,o)=>{
    assert.equal(o.transport,"custom")
    assert.equal(o.fetch,undefined)
    return n===1?"connection reset":undefined
  })
  recovery.compact(controller.signal)
  const call=runtime.streamSimple({provider:"example",api:"custom-api"},{},{
    sessionId:"summary",cacheRetention:"none",signal:controller.signal,transport:"custom"})
  assert.equal((await call.result()).stopReason,"stop")
  assert.deepEqual(times,[5000])
  assert.deepEqual(recovery.counts,{chat:0,compact:1})
  recovery.dispose()
})

test("a failed classifier cannot retry, abort chat, or change its timer",async()=>{
  const chat=new AbortController(),review=new AbortController()
  const waits=[]
  let wake,calls=0,checks=0
  const waiting=new Promise(r=>wake=r)
  const runtime={
    streamSimple(){
      const s=new Stream()
      if (++calls===1) s.push({type:"error",reason:"error",error:{stopReason:"error",errorMessage:"ECONNRESET"}})
      else s.push({type:"done",reason:"stop",message:{stopReason:"stop"}})
      s.end()
      return s
    },
    async classify(m,c,o) {
      checks++
      assert.equal(o.signal,review.signal)
      assert.equal(o.maxRetries,0)
      assert.equal(o.timeoutMs,30000)
      assert.equal(typeof o.fetch,"function")
      return {stopReason:"error",errorMessage:"ECONNRESET"}
    }
  }
  const original=runtime.classify
  const relay={forModel:(m,kind)=>({
    fetch:async()=>{throw Error("unexpected fetch")},
    wait(ms){waits.push([m.provider,kind,ms]);return waiting}
  })}
  const ctx={modelRegistry:{runtime},ui:{}}
  const recovery=installRecovery(ctx,"test",relay,{beforeRequest(){},observe(){}})
  const result=runtime.streamSimple(model,{},{sessionId:"test",signal:chat.signal})
  await new Promise(r=>setImmediate(r))
  const verdict=await runtime.classify({provider:"typesafe",api:"typesafe-system-one"},{},
    {signal:review.signal,maxRetries:0,timeoutMs:30000})
  assert.equal(verdict.stopReason,"error")
  review.abort()
  assert.equal(chat.signal.aborted,false)
  assert.equal(checks,1)
  assert.equal(calls,1)
  assert.deepEqual(waits,[["openai-codex","chat",5000]])
  wake()
  assert.equal((await result.result()).stopReason,"stop")
  recovery.dispose()
  assert.equal(runtime.classify,original)
})
