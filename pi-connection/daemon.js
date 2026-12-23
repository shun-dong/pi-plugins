import { createRequire } from "node:module"
import { createPool } from "./connection.js"
import { serve } from "./relay.js"

process.umask(0o077)
const [cli,socket,ms]=process.argv.slice(2)
const timeout=Number(ms)
// The launcher supplies a single immutable destination over a private pipe.
// Local HTTP clients cannot choose a host, path or redirect destination.
let config=""
for await (const chunk of process.stdin) config+=chunk
const route=JSON.parse(config)
const target=route.operation==="mcp-wakeup" ? undefined : new URL(route.url)
if (target && (target.protocol!=="https:" || target.username || target.password || target.hash))
  throw Error("Invalid relay destination")
const u=createRequire(cli)("undici")
const openPool=()=>createPool({...u,httpIdleTimeoutMs:timeout})
const request=target && (opts=>u.request(target.href,opts))
serve({socket,openPool,request,timeout})
