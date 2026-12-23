import test from "node:test"
import assert from "node:assert/strict"
import { setImmediate as tick } from "node:timers/promises"
import { installMcpRecovery } from "../mcp.js"

function fixture(t) {
  const waits = []
  let successes = 0
  const signals = {
    wait(ms, signal) {
      return new Promise(resolve => {
        waits.push({ ms, signal, resolve })
        signal.addEventListener("abort", resolve, { once: true })
      })
    },
    async online() { successes++ }
  }
  class Server {
    entry = { config: { url: "https://offline.invalid" } }
    calls = 0
    changed() {}
    connectFailed(error) {
      this.state = "failed"
      this.error = error.message
      this.changed()
    }
    async getClient() {
      this.calls++
      this.state = "connecting"
      this.changed()
      this.state = "connected"
      this.client = {}
      this.changed()
    }
  }
  const original = [Server.prototype.changed, Server.prototype.connectFailed]
  const recovery = installMcpRecovery(Server, signals)
  t.after(() => recovery.dispose())
  return { Server, waits, recovery, original, successes: () => successes }
}

test("only transient setup errors retry; services have independent backoff", async t => {
  const { Server, waits, successes } = fixture(t)
  const a = new Server(), b = new Server()
  for (const error of [
    {status:401}, {status:403}, {status:404}, {status:501},
    {code:"ENOENT"}, Error("invalid header"),
    new TypeError("fetch failed", { cause: Error("self-signed certificate") })
  ]) a.connectFailed(error)
  assert.equal(waits.length, 0)
  a.connectFailed(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }))
  b.connectFailed({ status:503 })
  assert.deepEqual(waits.map(w=>w.ms), [5000,5000])
  waits[1].resolve()
  await tick()
  b.changed()
  assert.deepEqual([a.calls,b.calls,successes()], [0,1,1])
  // A foreground reconnect can fail before the scheduled attempt.
  for (const ms of [10000,20000,40000,60000,60000]) {
    const prev = waits.at(-1)
    a.state = "connecting"
    a.changed()
    a.connectFailed({status:408})
    assert.equal(waits.at(-1).ms, ms)
    assert.ok(prev.signal.aborted || prev === waits[1])
  }
  waits.at(-1).resolve()
  await tick()
  assert.deepEqual([a.calls,b.calls,successes()], [1,1,2])
})

test("manual connect, sign-out, server removal and reload cancel pending work", async t => {
  const { Server, waits, recovery, original } = fixture(t)
  for (const state of ["connected","needs-auth","closed","dispose"]) {
    const s = new Server()
    s.state = "disconnected"
    s.changed()
    s.changed()
    if (state === "dispose") recovery.dispose()
    else if (state === "connected") await s.getClient()
    else {
      s.state = state
      s.closed = state === "closed"
      s.changed()
    }
    assert.equal(waits.at(-1).signal.aborted, true)
    await tick()
    assert.equal(s.calls, state === "connected" ? 1 : 0)
  }
  assert.equal(waits.length, 4)
  assert.deepEqual([Server.prototype.changed, Server.prototype.connectFailed], original)
})

