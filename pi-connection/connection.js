import { EventEmitter } from "node:events"

const COOLDOWN = 5 * 60_000
const KEEP_ALIVE = 60_000

// Mirror Pi's HTTP defaults, including its handling of late Undici error
// events. Request failures are still delivered to the original fetch caller.
export function createPool({ EnvHttpProxyAgent, Client, Pool, httpIdleTimeoutMs }) {
  const guard = dispatcher => {
    if (dispatcher instanceof EventEmitter)
      EventEmitter.prototype.on.call(dispatcher, "error", () => {})
    return dispatcher
  }
  const clientFactory = (origin, options) => guard(new Client(origin, options))
  const factory = (origin, options) => options.connections === 1
    ? clientFactory(origin, options)
    : guard(new Pool(origin, { ...options, factory: clientFactory }))
  const ms = httpIdleTimeoutMs === "disabled" ? 0 : Number(httpIdleTimeoutMs ?? 300_000)
  const timeout = Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : 300_000
  return guard(new EnvHttpProxyAgent({
    allowH2: false, proxyTunnel: true, clientFactory, factory,
    keepAliveTimeout: KEEP_ALIVE, keepAliveMaxTimeout: KEEP_ALIVE,
    bodyTimeout: timeout, headersTimeout: timeout,
    connect: { autoSelectFamilyAttemptTimeout: 2000 },
  }))
}

export function createConnection(host, sessionId, clock = () => performance.now()) {
  if (!sessionId) throw new Error("Missing session")
  const { provider, version, getGlobalDispatcher, setGlobalDispatcher } = host
  const sseOnly = host.transport === "sse"
  let due, resets = 0, closed = false

  function observe() {
    const stats = provider?.getOpenAICodexWebSocketDebugStats(sessionId)
    if (stats?.websocketFallbackActive) due ??= clock() + COOLDOWN
    else due = undefined
    return stats
  }

  function beforeRequest(force = false) {
    if (closed || sseOnly) return
    observe()
    if (due !== undefined && (force || clock() >= due)) {
      // In Pi 1.10.0 this also clears the failure flag. Never reset all sessions.
      provider.resetOpenAICodexWebSocketDebugStats(sessionId)
      due = undefined
      resets++
    }
  }

  observe()
  // Pi installs Undici as the process default. Use the same public API so
  // fetch, HTTP MCP and extensions all share the policy, with no URL routing.
  // An explicit dispatcher still wins. Never close the host-owned dispatcher.
  const original = getGlobalDispatcher()
  const pool = createPool(host)
  setGlobalDispatcher(pool)
  return {
    observe, beforeRequest,
    status() {
      const stats = observe()
      return { version, hasCodex:!!provider, sseOnly, resets, attached: getGlobalDispatcher() === pool,
        keepAliveSeconds: KEEP_ALIVE / 1000,
        created: stats?.connectionsCreated ?? 0, reused: stats?.connectionsReused ?? 0,
        fallback: due !== undefined,
        remaining: due === undefined ? 0 : Math.max(0, Math.ceil((due - clock()) / 1000)) }
    },
    dispose() {
      if (closed) return
      closed = true
      if (getGlobalDispatcher() === pool) setGlobalDispatcher(original)
      // Graceful close lets an existing response finish during /reload.
      void pool.close().catch(() => {})
    },
  }
}
