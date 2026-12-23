import { isCodex } from "./routes.js"
import { networkFailure, delayFor } from "./network.js"

function waitStatus(ctx,kind,n,ms) {
  const { ui } = ctx
  const end=Date.now()+ms
  const update=()=>{
    const text=(kind==="compact"?"Compaction":"Chat")+" | Waiting for network | Retry "+n+" in "+
      Math.max(0,Math.ceil((end-Date.now())/1000))+"s"
    if (kind==="chat" && ctx.mode==="tui" && ui.setWorkingMessage) ui.setWorkingMessage(text)
    else ui.setStatus?.("pi-connection",text)
  }
  update()
  const timer=setInterval(update,1000)
  return ()=>{
    clearInterval(timer)
    if (kind==="chat" && ctx.mode==="tui" && ui.setWorkingMessage) ui.setWorkingMessage()
    else ui.setStatus?.("pi-connection",undefined)
  }
}

// Pi emits message_end and appends a tree node when an error reaches agent-core.
// Keep the original model request pending across transient failures instead.
// Never rerun the agent loop, its prior tools, or a completed model request.
export function installRecovery(ctx,sessionId,relay,connection) {
  const runtime=ctx.modelRegistry?.runtime
  if (typeof runtime?.streamSimple!=="function") throw Error("Missing Pi stream runtime")
  const original=runtime.streamSimple
  const own=Object.getOwnPropertyDescriptor(runtime,"streamSimple")
  const lifetime=new AbortController()
  const counts={chat:0,compact:0}
  const classify=runtime.classify
  const ownClassify=Object.getOwnPropertyDescriptor(runtime,"classify")
  // A classifier has a separate cancellation signal, timeout and retry budget.
  // Only change the route for compatible HTTP calls. Never alter its verdict.
  function classifyScoped(model,context,options) {
    if (lifetime.signal.aborted || options?.fetch) return classify.apply(this,arguments)
    const route=relay.forModel?.(model,"classifier")
    if (!route?.fetch) return classify.apply(this,arguments)
    return classify.call(this,model,context,{...options,fetch:route.fetch})
  }
  let compactSignal
  function scoped(model,context,options) {
    const compact=!!compactSignal && compactSignal===options?.signal && options.cacheRetention==="none"
    if (lifetime.signal.aborted || !model?.provider || !model.api ||
        (!compact && (options?.sessionId!==sessionId || options?.disableContinuation)))
      return original.apply(this,arguments)
    const kind=compact?"compact":"chat"
    const signal=options.signal ? AbortSignal.any([options.signal,lifetime.signal]) : lifetime.signal
    const codex=isCodex(model)
    const route=relay.forModel?.(model,kind,options.fetch) ?? relay
    const get=options.fetch??route.fetch
    let status=0
    const params={...options,signal}
    if (get) params.fetch=async (...args)=>{
      status=0
      const r=await get(...args)
      status=r.status
      if (r.ok) void relay.mcp?.online()
      return r
    }
    const run=()=>{
      status=0
      if (codex && !compact) connection.beforeRequest()
      return original.call(this,model,context,params)
    }
    const first=run()
    if (!first?.push || !first?.end || !first?.result || !first[Symbol.asyncIterator]) return first
    const out=new first.constructor()
    async function pump() {
      let started=false,attempt=0,source=first
      for (;;) {
        let failure
        // Pi creates tool preview rows on message_update, before the model
        // commits a tool. A dropped stream must not leave orphan tool rows.
        const pending=[]
        for await (const event of source) {
          if (event.type==="error") {failure=event.error; break}
          if (event.type==="start") {
            if (started) continue
            started=true
          }
          if (event.type==="done") {
            for (const update of pending) out.push(update)
            out.push(event)
            out.end()
            if (!status) {
              void relay.mcp?.online()
              if (codex && !compact) void route.online?.()
            }
            return
          }
          if (event.type.startsWith("toolcall_") || pending.length) pending.push(event)
          else out.push(event)
        }
        if (!failure) {out.end(await source.result()); return}
        if (codex && !compact) connection.observe()
        const message=failure.errorMessage||""
        if (signal.aborted || failure.stopReason==="aborted" || status>=400 ||
            process.env.PI_CONNECTION_RETRY==="0" || !networkFailure(message)) {
          out.push({type:"error",reason:failure.stopReason,error:failure})
          out.end()
          return
        }
        counts[kind]++
        const delay=delayFor(++attempt)
        const clear=waitStatus(ctx,kind,attempt,delay)
        try { await route.wait(delay,signal) }
        catch(e) { if (!signal.aborted) throw e }
        finally { clear() }
        if (signal.aborted) {
          out.push({type:"error",reason:"aborted",error:{...failure,stopReason:"aborted",errorMessage:"Request was aborted"}})
          out.end()
          return
        }
        source=run()
      }
    }
    pump().catch(err=>{
      const reason=signal.aborted?"aborted":"error"
      out.push({type:"error",reason,error:{role:"assistant",content:[],api:model.api,provider:model.provider,
        model:model.id,stopReason:reason,errorMessage:signal.aborted?"Request was aborted":String(err.message),
        timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
          cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}})
      out.end()
    })
    return out
  }
  runtime.streamSimple=scoped
  if (typeof classify==="function") runtime.classify=classifyScoped
  return {
    compact(signal) {compactSignal=signal},
    counts,
    dispose() {
      lifetime.abort()
      if (runtime.classify===classifyScoped) {
        if (ownClassify) Object.defineProperty(runtime,"classify",ownClassify)
        else delete runtime.classify
      }
      if (runtime.streamSimple!==scoped) return
      if (own) Object.defineProperty(runtime,"streamSimple",own)
      else delete runtime.streamSimple
    }
  }
}
