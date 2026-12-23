import { delayFor, networkFailure } from "./network.js"
import { setTimeout as sleep } from "node:timers/promises"

function transient(error) {
  if (typeof error?.status === "number")
    return error.status === 408 || error.status === 429 ||
      (error.status >= 500 && error.status < 600 && error.status !== 501)
  if (["ENOENT", "EACCES", "EINVAL"].includes(error?.code)) return false
  return networkFailure(error) || error?.name === "McpTimeoutError"
}

// Pi 1.10 exposes configured servers but no public connection lifecycle hook.
// Observe the live CLI class. Only Pi opens transports and registers tools.
export function installMcpRecovery(Server, signals) {
  if (process.env.PI_CONNECTION_RETRY === "0") return
  const proto = Server?.prototype
  const changed = proto?.changed
  const failed = proto?.connectFailed
  if (![changed, failed, proto?.getClient].every(fn => typeof fn === "function")) return

  const jobs = new Map()
  const errors = new WeakMap()
  const announced = new WeakSet()
  let disposed = false, retries = 0

  function connectFailed(error) {
    // Pi flattens the error to a string before changed(). Keep its status and cause.
    errors.set(this, error)
    try { return failed.apply(this, arguments) }
    finally { errors.delete(this) }
  }

  function observe(server) {
    if (disposed) return
    const job = jobs.get(server)
    const http = !!server.entry.config.url
    if (server.closed || server.state === "needs-auth" || server.state === "connected" ||
        (server.state === "failed" && !transient(errors.get(server)))) {
      jobs.delete(server)
      job?.pending?.abort()
      if (http && server.state === "connected" && server.client && !announced.has(server.client)) {
        // A successful handshake is only a hint. Never reset a provider's retry state.
        announced.add(server.client)
        void signals.online().catch(() => {})
      }
      return
    }
    if (server.state === "connecting") {
      // A manual reconnect or a foreground call won the race.
      job?.pending?.abort()
      if (job) job.pending = undefined
      return
    }
    if (server.state !== "failed" && server.state !== "disconnected") return
    if (job?.pending) return
    const current = job ?? { attempt: 0, ignoreUntil: 0 }
    jobs.set(server, current)
    const pending = new AbortController()
    current.pending = pending
    const delay = delayFor(++current.attempt)
    const { signal } = pending
    async function retry() {
      // A busy provider must not drive a failing server into a tight loop.
      const start = performance.now()
      if (http && start >= current.ignoreUntil) {
        await signals.wait(delay, signal)
        if (!signal.aborted && performance.now() - start < delay - 100)
          current.ignoreUntil = performance.now() + delay
      } else await sleep(delay, undefined, { signal, ref: false })
      if (signal.aborted || server.closed || disposed || jobs.get(server) !== current ||
          !["failed", "disconnected"].includes(server.state)) return
      current.pending = undefined
      retries++
      // getClient coalesces with Pi's own opening promise. Its state changes
      // schedule the next attempt or remove the job. Never replay tools/call.
      await server.getClient()
    }
    void retry().catch(() => {})
  }

  function onChange() {
    const result = changed.apply(this, arguments)
    observe(this)
    return result
  }
  proto.connectFailed = connectFailed
  proto.changed = onChange
  return {
    status: () => "recovering " + jobs.size + ", background attempts " + retries,
    dispose() {
      disposed = true
      if (proto.changed === onChange) proto.changed = changed
      if (proto.connectFailed === connectFailed) proto.connectFailed = failed
      for (const job of jobs.values()) job.pending?.abort()
      jobs.clear()
    }
  }
}

