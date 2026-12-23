// Pi 1.10.0 only exposes isIdle() to extension commands. Identify the receiver
// of that synchronous getter and restore its exact descriptor before any await.
// No session reference or prototype patch survives this call.
function currentSession(ctx, AgentSession) {
  const proto = AgentSession?.prototype
  const prop = proto && Object.getOwnPropertyDescriptor(proto, "isIdle")
  if (!prop?.configurable || !prop.get) return
  let session
  try {
    Object.defineProperty(proto, "isIdle", {...prop, get() {
      session = this
      return prop.get.call(this)
    }})
    if (!ctx.isIdle()) return
  } finally {
    Object.defineProperty(proto, "isIdle", prop)
  }
  if (session?.sessionId === ctx.sessionManager.getSessionId()) return session
}

function pending(messages) {
  let i = messages.length - 1
  while (i >= 0 && messages[i].role === "system") i--
  const tail = messages[i]
  if (!tail) return
  if (tail.role === "user" || tail.role === "toolResult") return {tail}
  if (tail.role !== "assistant" || !["error", "aborted"].includes(tail.stopReason)) return
  do { i-- } while (i >= 0 && messages[i].role === "system")
  if (["user","toolResult"].includes(messages[i]?.role)) return {tail, failed:tail}
}

export async function resume(ctx, AgentSession) {
  const session = currentSession(ctx, AgentSession)
  const agent = session?.agent
  if (typeof agent?.continue !== "function" || typeof session._startRun !== "function" ||
      typeof session._omitRecoveryAttempt !== "function" || typeof agent.prompt !== "function")
    throw Error("This Pi runtime does not expose the required continuation hooks.")
  const request = pending(agent.state.messages)
  if (!request) return ctx.ui.notify("No unfinished request on this branch.", "info")
  if (ctx.hasPendingMessages?.()) return ctx.ui.notify("Resolve queued messages before resuming.", "info")

  // Let Pi own compaction, active-run state, abort, retries and settlement.
  // The local trigger is consumed before Pi can append or send any message.
  const trigger = {role:"custom",customType:"pi-connection:resume",display:false,
    content:[],timestamp:Date.now()}
  const own = Object.getOwnPropertyDescriptor(agent,"prompt")
  const prompt = agent.prompt
  function restore() {
    if (agent.prompt !== enter) return
    if (own) Object.defineProperty(agent,"prompt",own)
    else delete agent.prompt
  }
  function enter(messages) {
    restore()
    if (!Array.isArray(messages) || !messages.includes(trigger))
      throw Error("Unexpected Pi run structure.")
    if (session._agentRunAbortRequested) return
    const live = pending(agent.state.messages)
    if (!live || live.tail !== request.tail) throw Error("The active request changed.")
    if (live.failed) session._omitRecoveryAttempt(live.failed)
    const extra = messages.filter(m=>m!==trigger)
    // Preserve any real system changes or context added by other extensions.
    if (extra.length) return prompt.call(agent,extra)
    return agent.continue()
  }
  agent.prompt = enter
  try {
    await session._startRun({messageType:"custom",message:trigger})
  } finally {
    restore()
  }
}
