import { installMcpRecovery } from "./mcp.js"
import { sharedClient } from "./shared.js"
import { installRecovery } from "./recovery.js"
import { installCompaction } from "./compaction.js"
import { realpathSync, readdirSync } from "node:fs"
import { dirname, join, basename } from "node:path"
import { createRequire } from "node:module"
import { createConnection } from "./connection.js"

// The CLI bundles its own copy of pi-ai. Loading a second copy from npm
// would clear a different fallback set and have no effect on the session.
export function loadHost(entry = process.argv[1]) {
  const cli = realpathSync(entry)
  const bundle = dirname(cli)
  const root = dirname(dirname(bundle))
  if (basename(bundle) !== "bundle" || basename(root) !== "pi-coding-agent")
    throw new Error("Unsupported Pi launcher")
  const requireHost = createRequire(cli)
  const version = requireHost(join(root, "package.json")).version
  const chunks = join(bundle, "chunks")
  const names = readdirSync(chunks).filter(n => /^openai-codex-responses-[\w-]+\.js$/.test(n))
  // A missing Codex module must not disable ordinary HTTPS providers.
  let provider
  if (names.length === 1) {
    try {
      const candidate = requireHost(join(chunks, names[0]))
      if (typeof candidate.getOpenAICodexWebSocketDebugStats === "function" &&
          typeof candidate.resetOpenAICodexWebSocketDebugStats === "function")
        provider = candidate
    } catch { /* optional WebSocket hooks */ }
  }
  let McpServerConnection
  const runtime = readdirSync(chunks).filter(n => /^runtime-[\w-]+\.js$/.test(n))
  if (runtime.length === 1) {
    try { McpServerConnection = requireHost(join(chunks, runtime[0])).McpServerConnection }
    catch { /* Keep chat and compaction available on incompatible MCP builds. */ }
  }
  const { EnvHttpProxyAgent, Client, Pool, getGlobalDispatcher, setGlobalDispatcher } = requireHost("undici")
  return { cli, McpServerConnection, fetch:requireHost("undici").fetch, provider, version, EnvHttpProxyAgent, Client, Pool, getGlobalDispatcher, setGlobalDispatcher }
}

export default function piConnection(pi, AgentSession) {
  let connection, relay, recovery, mcp
  const compactionStatus = installCompaction(pi, () => !!connection)
  pi.on("session_before_compact", e=>{ recovery?.compact(e.signal) })
  pi.on("session_compact", ()=>{ recovery?.compact() })
  pi.on("session_compact_failed", ()=>{ recovery?.compact() })
  const dispose = () => {
    mcp?.dispose()
    mcp = undefined
    recovery?.dispose()
    recovery = undefined
    relay?.dispose()
    relay = undefined
    connection?.dispose()
    connection = undefined
  }
  pi.on("session_start", (_event, ctx) => {
    dispose()
    if (process.env.PI_CONNECTION_DISABLE === "1") return
    try {
      const { httpIdleTimeoutMs, transport } = pi.getSettings()
      const host = { ...loadHost(), httpIdleTimeoutMs, transport }
      const sessionId = ctx.sessionManager.getSessionId()
      connection = createConnection(host, sessionId)
      relay = sharedClient(host)
      recovery = installRecovery(ctx, sessionId, relay, connection)
      mcp = installMcpRecovery(host.McpServerConnection, relay.mcp)
    } catch {
      dispose()
      ctx.ui.notify("This Pi runtime is incompatible with pi-connection. Run /connection to check its status.", "warning")
    }
  })
  pi.on("session_shutdown", dispose)
  pi.on("after_provider_response", () => { connection?.observe() })
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant" && message.api === "openai-codex-responses")
      connection?.observe()
  })
  pi.registerCommand("continue", {
    description: "Resume an interrupted request on the current branch",
    handler: async (args, ctx) => {
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy. No message was queued.", "info")
      if (args.trim()) return ctx.ui.notify("Use /continue without arguments. Send new instructions as a regular message.", "info")
      try {
        const { resume } = await import("./resume.js")
        await resume(ctx, AgentSession)
      } catch (error) {
        ctx.ui.notify("Cannot resume this request. " + error.message, "warning")
      }
    }
  })
  pi.registerCommand("connection", {
    description: "Show connection status or add retry to clear the WebSocket cooldown",
    handler: async (args, ctx) => {
      if (!connection) return ctx.ui.notify("pi-connection is inactive. Check your Pi version and PI_CONNECTION_DISABLE.", "warning")
      if (args.trim() && args.trim() !== "retry")
        return ctx.ui.notify("Use /connection or /connection retry.", "warning")
      if (args.trim() === "retry") {
        if (!connection.status().hasCodex) return ctx.ui.notify("Codex WebSocket hooks are unavailable.", "warning")
        if (connection.status().sseOnly) return ctx.ui.notify("Pi is configured to use SSE. WebSocket retries are disabled.", "info")
        if (!ctx.isIdle()) return ctx.ui.notify("Wait for the current request to finish and try again.", "warning")
        connection.beforeRequest(true)
      }
      const s = connection.status()
      const ws = !s.hasCodex ? "Codex hooks unavailable" : s.sseOnly ? "disabled in Pi settings" : s.fallback ? "using SSE fallback, retry eligible in " + s.remaining + "s"
        : "eligible" + (s.created ? ", opened " + s.created + ", reused " + s.reused : "")
      ctx.ui.notify([
        "pi-connection | Pi " + s.version,
        "Codex WebSocket | " + ws + " | cooldown resets " + s.resets,
        "Compaction | " + compactionStatus(),
        "Shared HTTPS service | " + relay.status(),
        "Network retries | " + (process.env.PI_CONNECTION_RETRY === "0" ? "disabled" :
          "chat " + recovery.counts.chat + ", compaction " + recovery.counts.compact),
        "MCP | " + (mcp?.status() ?? (process.env.PI_CONNECTION_RETRY === "0" ? "disabled" : "hooks unavailable")),
        "Default HTTP pool | " + (s.attached ? "enabled, idle limit " + s.keepAliveSeconds + "s" : "replaced by another component"),
      ].join("\n"), "info")
    }
  })
}
