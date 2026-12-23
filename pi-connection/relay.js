// One owner-only Unix socket per provider, endpoint, operation and proxy configuration. No listening TCP port.
// The destination is fixed by the daemon, never taken from a client request.
import http from "node:http"
import { createHash } from "node:crypto"
import { chmodSync, lstatSync, unlinkSync } from "node:fs"
import { pipeline } from "node:stream/promises"
import { networkFailure } from "./network.js"

const credentialHeaders = ["authorization","x-api-key","api-key","x-goog-api-key"]
const identityHeaders = [...credentialHeaders,"chatgpt-account-id","openai-organization","openai-project",
  "x-goog-user-project","anthropic-organization-id"]
const hop = new Set(["connection","host","upgrade","keep-alive","proxy-connection",
  "proxy-authorization","proxy-authenticate","te","trailer","transfer-encoding"])
function clean(headers) {
  const skip = new Set([...hop, ...(headers.connection || "").toLowerCase().split(/,\s*/)])
  return Object.fromEntries(Object.entries(headers).filter(([k]) =>
    !skip.has(k) && !k.startsWith("x-pic-")))
}

export function serve({ socket, openPool, request, timeout, idleMs=180000 }) {
  const clients = new Map()
  const waiting = new Set()
  let offline = false, probe, active = 0, last = Date.now()
  function recovered() {
    offline = false
    for (const release of [...waiting]) release()
  }
  function fail(res, retry) {
    if (res.headersSent) return res.destroy()
    res.writeHead(599, {"x-pic-error":retry ? "network" : "transport"})
    res.end()
  }
  async function forward(req,res) {
    if (req.method === "POST" && req.url === "/online") {
      recovered()
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(204,{"x-pic-version":"2"})
      res.end()
      return
    }
    if (req.method === "GET" && /^\/wait\/\d{1,5}$/.test(req.url)) {
      const release = () => {
        clearTimeout(timer)
        waiting.delete(release)
        if (!res.destroyed) { res.writeHead(204); res.end() }
      }
      const timer = setTimeout(release, Math.min(60000,Number(req.url.slice(6))))
      waiting.add(release)
      res.once("close",release)
      return
    }
    if (!request || req.method !== "POST" || req.url !== "/responses" || !credentialHeaders.some(k=>req.headers[k])) { res.writeHead(403); res.end(); return }
    const ctrl = new AbortController()
    res.once("close", () => { if (!res.writableFinished) ctrl.abort() })
    const { signal } = ctrl
    // Only the first request after an outage probes the route. Other callers
    // retain their own bodies and cancellation; a failed probe is never replayed.
    if (probe) {
      const ok = await probe
      if (signal.aborted) return
      if (!ok) { req.resume(); return fail(res,true) }
    }
    let finish
    if (offline && !probe) {
      probe = new Promise(resolve => { finish = ok => { probe = undefined; resolve(ok) } })
    }
    const key = createHash("sha256").update(JSON.stringify(identityHeaders.map(k=>req.headers[k]))).digest("hex")
    let entry = clients.get(key)
    if (!entry) {
      try { entry = {pool:openPool(), count:0} }
      catch (e) { finish?.(false); throw e }
      clients.set(key,entry)
    }
    entry.count++
    try {
      const headers = clean(req.headers)
      headers["accept-encoding"] = "identity"
      const response = await request({method:"POST", headers, body:req, signal,
        dispatcher:entry.pool, maxRedirections:0, headersTimeout:timeout, bodyTimeout:timeout})
      if (response.statusCode >= 200 && response.statusCode < 300) recovered()
      finish?.(true)
      finish = undefined
      res.writeHead(response.statusCode,clean(response.headers))
      res.flushHeaders()
      await pipeline(response.body,res,{signal})
    } catch (e) {
      if (!signal.aborted) {
        const retry = networkFailure(e)
        if (retry) offline = true
        req.resume()
        fail(res,retry)
      }
    } finally {
      finish?.(false)
      entry.count--
      entry.last = Date.now()
    }
  }
  const server = http.createServer({requestTimeout:0,headersTimeout:15000}, (req,res) => {
    active++
    let done = false
    const end = () => { if (!done) {done=true; active--; last=Date.now()} }
    res.once("close",end)
    res.once("finish",end)
    forward(req,res).catch(()=>fail(res,false))
  })
  server.on("close",()=>{
    clearInterval(sweep)
    for(const c of clients.values()) void c.pool.close().catch(()=>{})
  })
  const sweep=setInterval(()=>{
    const now=Date.now()
    for(const [key,c] of clients) if(!c.count && now-c.last>90000) {
      clients.delete(key)
      void c.pool.close().catch(()=>{})
    }
    if(!active && now-last>idleMs) server.close()
  },10000)
  sweep.unref()
  // A crashed instance can leave its socket behind. The launcher holds flock.
  try {
    const st=lstatSync(socket)
    if (!st.isSocket() || st.uid!==process.getuid()) throw Error("Unsafe socket")
    unlinkSync(socket)
  } catch(e) { if(e.code!=="ENOENT") throw e }
  server.listen(socket,()=>chmodSync(socket,0o600))
  return server
}
