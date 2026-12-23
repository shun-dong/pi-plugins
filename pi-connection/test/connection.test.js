import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, realpathSync, readdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { homedir } from "node:os"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import { createServer } from "node:http"
import { setTimeout as wait } from "node:timers/promises"
import { loadHost } from "../index.js"
import { createConnection } from "../connection.js"

const root = join(homedir(), ".pi/agent/install")
const version = readFileSync(join(root, "current-version"), "utf8").trim()
const cli = realpathSync(join(root, "releases", version, "node_modules/.bin/pi"))
const host = loadHost(cli)
const { provider } = host
const undici = createRequire(cli)("undici")
const url = "https://chatgpt.com/backend-api/codex/responses"

test("same Codex module as the ESM CLI, actual fallback flag, no duplicate POST", async t => {
  const dir = join(dirname(cli), "chunks")
  const chunk = readdirSync(dir).find(f => /^openai-codex-responses-.*\.js$/.test(f))
  const native = await import(pathToFileURL(join(dir, chunk)).href)
  assert.equal(native.stream, provider.stream)
  const calls = []
  let healthy=false, dropMidstream=false
  const oldWS = globalThis.WebSocket, oldFetch = globalThis.fetch
  // No real account, no traffic. Inject failure before any WS frame can be sent.
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super()
      calls.push("WS")
      this.readyState = healthy ? 1 : 3
      queueMicrotask(() => this.dispatchEvent(new Event(healthy ? "open" : "error")))
    }
    send() {
      calls.push("send")
      const emit = type => this.dispatchEvent(new MessageEvent("message", { data:JSON.stringify({
        type, response:{id:"resp_1",status:"completed",output:[],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}
      }) }))
      setImmediate(() => {
        if (dropMidstream) {
          emit("response.created")
          setTimeout(() => this.dispatchEvent(new Event("error")),10)
        } else emit("response.completed")
      })
    }
    close() {this.readyState=3}
  }
  globalThis.fetch = async (input, options) => {
    calls.push(options.dispatcher ? "explicit" : "SSE")
    return new Response('{"error":{"message":"offline test"}}',{status:400})
  }
  let now = 0
  const connection = createConnection(host, "A", () => now)
  t.after(() => {
    provider.closeOpenAICodexWebSocketSessions("A")
    connection.dispose()
    globalThis.WebSocket = oldWS
    globalThis.fetch = oldFetch
    for (const id of ["A","B"]) provider.resetOpenAICodexWebSocketDebugStats(id)
  })
  const payload = {"https://api.openai.com/auth": {chatgpt_account_id: "offline"}}
  const apiKey = "test." + Buffer.from(JSON.stringify(payload)).toString("base64") + ".test"
  const model = { id:"test",provider:"openai-codex",api:"openai-codex-responses",
    cost:{input:0,output:0,cacheWrite:0,cacheRead:0},
    baseUrl:url, input:["text"], reasoning:false }
  async function turn(sessionId) {
    calls.length = 0
    await native.stream(model, {messages:[]}, {
      transport:"auto", sessionId, apiKey, maxRetries:0,
      onPayload: () => { if (sessionId === "A") connection.beforeRequest() }
    }).result()
    if (sessionId === "A") connection.observe()
    return calls.slice()
  }
  assert.deepEqual(await turn("B"), ["WS","SSE"])
  assert.deepEqual(await turn("A"), ["WS","SSE"])
  assert.equal(connection.status().remaining, 300)
  now = 60_000
  assert.deepEqual(await turn("A"), ["SSE"])
  assert.equal(connection.status().remaining, 240)
  now = 299_999
  assert.equal(connection.status().remaining, 1)
  assert.deepEqual(await turn("A"), ["SSE"])
  now = 300_000
  assert.deepEqual(await turn("A"), ["WS","SSE"])
  assert.equal(connection.status().resets, 1)
  assert.equal(connection.status().remaining, 300)
  assert.deepEqual(await turn("A"), ["SSE"])
  assert.deepEqual(await turn("B"), ["SSE"])
  connection.beforeRequest(true)
  assert.equal(connection.status().fallback, false)
  assert.deepEqual(await turn("A"), ["WS","SSE"])
  assert.equal(connection.status().attached, true)
  healthy=true
  now+=300_000
  assert.deepEqual(await turn("A"), ["WS","send"])
  assert.deepEqual(await turn("A"), ["send"])
  assert.equal(connection.status().reused,1)
  assert.equal(connection.status().fallback,false)
  dropMidstream=true
  assert.deepEqual(await turn("A"), ["send"])
  connection.observe()
  assert.equal(connection.status().fallback,true)
  assert.deepEqual(await turn("A"), ["SSE"])
})

test("default dispatcher restored on shutdown, external replacements retained", async () => {
  const original = undici.getGlobalDispatcher()
  const fetchBefore = globalThis.fetch
  const c = createConnection(host, "A")
  const installed = undici.getGlobalDispatcher()
  assert.notEqual(installed,original)
  assert.equal(globalThis.fetch, fetchBefore)
  assert.equal(c.status().keepAliveSeconds, 60)
  c.dispose()
  c.dispose()
  assert.equal(undici.getGlobalDispatcher(),original)
  assert.equal(original.closed,false)
  const replacement = new undici.Agent()
  try {
    const c2 = createConnection(host, "A")
    undici.setGlobalDispatcher(replacement)
    assert.equal(c2.status().attached,false)
    c2.dispose()
    assert.equal(undici.getGlobalDispatcher(),replacement)
  } finally {
    undici.setGlobalDispatcher(original)
    await replacement.close()
  }
})

test("custom read timeout and explicit SSE mode are preserved", () => {
  for (const [setting, expected] of [[30000,30000],["disabled",0],[0,0],[undefined,300000]]) {
    let closed=0, options, current={}
    class FakeAgent {
      constructor(opts) { options=opts }
      async close() { closed++ }
    }
    const stub = {
      getOpenAICodexWebSocketDebugStats: () => ({websocketFallbackActive:true}),
      resetOpenAICodexWebSocketDebugStats: () => assert.fail("forced SSE must remain in effect")
    }
    const c = createConnection({provider:stub,EnvHttpProxyAgent:FakeAgent,transport:"sse",httpIdleTimeoutMs:setting,
      getGlobalDispatcher:()=>current, setGlobalDispatcher:agent=>{current=agent}},"A")
    c.beforeRequest(true)
    assert.equal(options.headersTimeout,expected)
    assert.equal(options.bodyTimeout,expected)
    assert.equal(options.keepAliveTimeout,60000)
    assert.equal(options.keepAliveMaxTimeout,60000)
    assert.equal(options.proxyTunnel,true)
    assert.equal(c.status().sseOnly,true)
    c.dispose()
    c.dispose()
    assert.equal(closed,1)
  }
})

test("HTTP and real Pi MCP transport reuse sockets after 6s; explicit dispatchers stay separate", async t => {
  const runtime = join(dirname(cli),"../extensions/mcp/runtime.js")
  const { McpServerConnection, createDefaultTransport } = await import(pathToFileURL(runtime).href)
  const savedProxy = process.env.no_proxy
  process.env.no_proxy = "localhost,127.0.0.1"
  const connection = createConnection(host,"A")
  const explicit = new undici.Agent({keepAliveTimeout:1000})
  const hits = { plain:[], custom:[], tools:[] }
  const server = createServer(async (req,res) => {
    const send = data => {
      res.writeHead(200,{"Connection":"keep-alive","Content-Type":"application/json"})
      res.end(JSON.stringify(data))
    }
    if(req.url!=="/mcp") {
      hits[req.url.slice(1)].push(req.socket)
      send({ok:true})
      return
    }
    if(req.method!=="POST"){res.writeHead(405);res.end();return}
    let raw=""
    for await(const chunk of req) raw+=chunk
    const {method,params,id}=JSON.parse(raw)
    let result
    if(method==="initialize") result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"test",version:"1"}}
    else if(method==="tools/list") result={tools:[{name:"demo",inputSchema:{type:"object"}}]}
    else if(method==="tools/call"){
      hits.tools.push(req.socket)
      if(params.arguments?.reset){req.socket.destroy();return}
      result={content:[{type:"text",text:"ok"}]}
    } else {res.writeHead(202);res.end();return}
    send({jsonrpc:"2.0",id,result})
  })
  server.keepAliveTimeout=20000
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve))
  const local="http://127.0.0.1:"+server.address().port
  const mcp = new McpServerConnection({entry:{name:"local",config:{url:local+"/mcp",headers:{Authorization:"mock"},timeout:5}},
    cwd:process.cwd(),createTransport:createDefaultTransport,onTools(){},onChange(){}})
  t.after(async ()=>{
    await mcp.close()
    connection.dispose()
    if(savedProxy===undefined) delete process.env.no_proxy
    else process.env.no_proxy=savedProxy
    await explicit.close()
    server.closeAllConnections()
    server.close()
  })
  await mcp.getClient()
  async function round() {
    const results=await Promise.all([
      mcp.callTool("demo",{}),
      undici.fetch(local+"/plain").then(r=>r.json()),
      undici.fetch(local+"/custom",{dispatcher:explicit}).then(r=>r.json())
    ])
    assert.equal(results[0].content[0].text,"ok")
  }
  await round()
  await wait(6000)
  await round()
  const first=new Set([hits.tools[0],hits.plain[0]])
  assert.ok(first.has(hits.tools[1]) && first.has(hits.plain[1]))
  assert.notEqual(hits.custom[0],hits.custom[1])
  await assert.rejects(mcp.callTool("demo",{reset:true}),/fetch failed/)
  assert.equal(hits.tools.length,3)
  assert.equal((await mcp.callTool("demo",{})).content[0].text,"ok")
})
