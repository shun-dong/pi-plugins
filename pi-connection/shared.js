import { spawn } from "node:child_process"
import { existsSync, lstatSync, mkdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"

import { endpoint, isCodex, supportsFetch } from "./routes.js"
const local = "http://localhost"
export function address(cli,timeout,env,route) {
  const dir="/tmp/pi-connection-"+process.getuid()
  try { mkdirSync(dir,{mode:0o700}) } catch(e) { if(e.code!=="EEXIST") throw e }
  const st=lstatSync(dir)
  if (!st.isDirectory() || st.uid!==process.getuid() || (st.mode&0o077)!==0)
    throw Error("Unsafe relay directory")
  const id=createHash("sha256").update(JSON.stringify(["v2",cli,timeout,env,route])).digest("hex").slice(0,24)
  return dir+"/"+id+".sock"
}
function launch(cli,socket,timeout,env,route) {
  const entry=fileURLToPath(new URL("./daemon.js",import.meta.url))
  const child=spawn("/usr/bin/flock",["-n","-F",socket+".lock",process.execPath,entry,cli,socket,String(timeout)],
    {cwd:"/",detached:true,stdio:["pipe","ignore","ignore"],env})
  child.on("error",()=>{})
  child.stdin?.on("error",()=>{})
  child.stdin?.end(JSON.stringify(route))
  child.unref()
}

function routeClient({cli,Pool,fetch:send,httpIdleTimeoutMs},route,start) {
  const env={}
  for (const key of ["HTTP_PROXY","HTTPS_PROXY","NO_PROXY","http_proxy","https_proxy","no_proxy",
    "NODE_EXTRA_CA_CERTS","SSL_CERT_FILE","SSL_CERT_DIR","NODE_USE_SYSTEM_CA"])
    if (process.env[key]!==undefined) env[key]=process.env[key]
  const ms = httpIdleTimeoutMs==="disabled"?0:Number(httpIdleTimeoutMs??300000)
  const timeout=Number.isFinite(ms)&&ms>=0?Math.floor(ms):300000
  let socket, dispatcher, opening, closed=false, connected=false
  const enabled=process.env.PI_CONNECTION_SHARED!=="0" && process.platform==="linux"
  let state=enabled?"starts on demand":"disabled"
  const ping=async()=>{
    try {
      const st=lstatSync(socket)
      if (!st.isSocket() || st.uid!==process.getuid() || st.mode&0o077) return false
      const res=await send(local+"/health",{dispatcher,signal:AbortSignal.timeout(600),redirect:"error"})
      return res.status===204 && res.headers.get("x-pic-version")==="2"
    } catch { return false }
  }
  async function open() {
    if (closed) return false
    socket??=address(cli,timeout,env,route)
    dispatcher??=new Pool(local,{socketPath:socket,allowH2:false,headersTimeout:timeout,bodyTimeout:timeout})
    if(await ping()) return true
    start(cli,socket,timeout,env,route)
    for (let i=0;i<35 && !closed;i++) {
      await sleep(60)
      if(await ping()) return true
    }
    return false
  }
  // A successful WebSocket in a different process can wake existing SSE
  // waiters without launching a service just for a WebSocket-only session.
  async function existing() {
    if (!enabled || closed) return false
    try {
      socket??=address(cli,timeout,env,route)
      if (!existsSync(socket)) return false
      return connected || await ready()
    } catch { return false }
  }
  // A classifier may have a shorter deadline than the service startup.
  // Stop waiting for this caller without canceling a different caller's startup.
  async function preflight(signal) {
    signal?.throwIfAborted()
    if (!signal) return ready()
    let abort
    const canceled=new Promise((_,reject)=>{
      abort=()=>reject(signal.reason)
      signal.addEventListener("abort",abort,{once:true})
    })
    try { return await Promise.race([ready(),canceled]) }
    finally { signal.removeEventListener("abort",abort) }
  }
  async function ready() {
    opening??=open().catch(()=>false).finally(()=>{opening=undefined})
    connected=await opening
    state=connected?"connected":"unavailable, using the default Pi connection"
    return connected
  }
  return {
    status:()=>state,
    async fetch(url,init) {
      if (!enabled || closed || String(url)!==route.url || !await preflight(init.signal))
        return globalThis.fetch(url,init)
      init.signal?.throwIfAborted()
      // Never re-submit a POST on an ambiguous local failure. Only a failed
      // preflight above may choose the original Pi path for this attempt.
      const response=await send(local+"/responses",{...init,dispatcher,redirect:"error"})
      if (response.status===599 && response.headers.has("x-pic-error")) {
        await response.body?.cancel()
        throw Error(response.headers.get("x-pic-error")==="network"?
          "Provider connection failed":"Provider relay transport error (check TLS and proxy settings)")
      }
      return response
    },
    async online() {
      if (!await existing()) return
      try {
        await send(local+"/online",{method:"POST",dispatcher,signal:AbortSignal.timeout(800),redirect:"error"})
      } catch {}
    },
    async wait(ms,signal) {
      if (route.operation==="mcp-wakeup") {
        const end=Date.now()+ms
        const available=enabled && !closed && await preflight(signal)
        ms=Math.max(0,end-Date.now())
        if (!available || !ms) return sleep(ms,null,{signal,ref:false})
      } else if (!await existing()) return sleep(ms,null,{signal})
      const end=Date.now()+ms
      try {
        const r=await send(local+"/wait/"+ms,{dispatcher,redirect:"error",
          signal:AbortSignal.any([signal,AbortSignal.timeout(ms+500)])})
        if (r.status===204) return
        await r.body?.cancel()
      } catch {}
      await sleep(Math.max(0,end-Date.now()),null,{signal})
    },
    dispose() {
      closed=true
      if (dispatcher) void dispatcher.close().catch(()=>{})
    }
  }
}

// Each request retains its own lane. A classifier can neither wait on a chat
// probe nor signal that an unrelated provider has recovered.
export function sharedClient(host,start=launch) {
  const clients=new Map()
  const enabled=process.env.PI_CONNECTION_SHARED!=="0" && process.platform==="linux"
  let closed=false
  // Only wait/online/health are available on this private socket. No MCP
  // endpoint, token or tool request is ever sent to the shared service.
  const mcp=routeClient(host,{operation:"mcp-wakeup"},start)
  function lookup(route) {
    const key=JSON.stringify(route)
    if(!clients.has(key)) {
      const client=routeClient(host,route,start)
      clients.set(key,{route,client})
    }
    return clients.get(key).client
  }
  return {
    mcp,
    forModel(model,kind,customFetch) {
      const canShare=enabled && !customFetch && supportsFetch(model)
      const routeFor=url=>({provider:model.provider,api:model.api,
        operation:kind==="classifier"?"classifier":"chat",url})
      let client
      return {
        fetch:canShare ? async(input,init)=>{
          const url=endpoint(model,input,init)
          client=url && !closed ? lookup(routeFor(url)):undefined
          return client ? client.fetch(url,init):globalThis.fetch(input,init)
        } : undefined,
        wait(ms,signal) {
          return client ? client.wait(ms,signal):sleep(ms,null,{signal})
        },
        async online() {
          if (!canShare || closed || !isCodex(model)) return
          const base=(model.baseUrl || "https://chatgpt.com/backend-api").replace(/\/+$/,"")
          if (base!=="https://chatgpt.com/backend-api") return
          await lookup(routeFor(base+"/codex/responses")).online()
        }
      }
    },
    status() {
      if (!enabled) return "disabled"
      const states=new Set([...clients.values()].map(({route,client})=>
        route.provider+" ("+route.operation+") "+client.status()))
      return [...states].join(", ") || "starts on demand"
    },
    dispose() {
      closed=true
      mcp.dispose()
      for (const {client} of clients.values()) client.dispose()
      clients.clear()
    }
  }
}
