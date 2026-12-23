import { isCodex } from "./routes.js"
// Pi 1.10.0 does not forward the chat transport to completeSummarization.
// Match the signal Pi creates for one compaction, including both parts of a
// split turn and Pi's own retries. Keep native routing, authentication,
// serialization, usage accounting and checkpoint commits unchanged.
export function installCompaction(pi, enabled) {
  let active, last = "no activity yet", count = 0
  const release = () => {
    active?.restore()
    active = undefined
  }
  const reset = () => { release(); last = "no activity yet"; count = 0 }
  pi.on("session_shutdown", reset)
  pi.on("session_before_compact", (event, ctx) => {
    release()
    if (!enabled() || !ctx.model || event.signal?.aborted) return
    if (!isCodex(ctx.model)) {
      active = {calls:0, restore() {}}
      last = "in progress"
      return
    }
    // ModelRegistry.runtime is a private implementation detail. Do nothing
    // if a later Pi version no longer exposes the same stream entry point.
    const runtime = ctx.modelRegistry?.runtime
    const original = runtime?.streamSimple
    if (typeof original !== "function" || !event.signal) {
      last = "unsupported version, using Pi defaults"
      return
    }
    const own = Object.getOwnPropertyDescriptor(runtime, "streamSimple")
    const request = {calls:0, restore() {
      if (runtime.streamSimple !== scoped) return
      if (own) Object.defineProperty(runtime, "streamSimple", own)
      else delete runtime.streamSimple
    }}
    function scoped(model, context, options) {
      if (active === request && options?.signal === event.signal &&
          options.cacheRetention === "none" && model?.provider === "openai-codex" &&
          model.api === "openai-codex-responses") {
        count++
        request.calls++
        return original.call(this, model, context, {...options, transport:"sse"})
      }
      return original.apply(this, arguments)
    }
    runtime.streamSimple = scoped
    active = request
    last = "in progress"
  })
  pi.on("session_compact", () => {
    if (active) last = active.calls ? "completed over SSE" : "completed by Pi or another extension"
    release()
  })
  pi.on("session_compact_failed", (event, ctx) => {
    if (!active) return
    const used = active.calls > 0
    release()
    if (event.aborted) { last = "canceled"; return }
    last = (used ? "SSE " : "") + "compaction failed"
    const pause = event.reason !== "manual"
    if (pause) ctx.abort()
    ctx.ui.notify(pause ? "Automatic compaction failed. The turn is paused. Retry with /compact before continuing." :
      "Manual compaction failed. No new summary was saved. Retry with /compact.", "warning")
  })
  return () => last + ", SSE summary requests since load " + count
}

