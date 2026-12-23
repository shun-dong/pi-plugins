// Only adapters known to accept a fetch override get an injected transport.
// Other chat adapters still use request-level recovery with their native I/O.
const adapters = new Set([
  "openai-codex-responses","openai-responses","openai-completions","azure-openai-responses",
  "anthropic-messages","google-generative-ai","google-interactions","google-vertex",
  "mistral-conversations","pi-messages","typesafe-system-one","pi-decision","openai-decisions"
])
export function isCodex(model) {
  return model?.provider==="openai-codex" && model.api==="openai-codex-responses"
}
export function supportsFetch(model) {
  return adapters.has(model?.api)
}
export function endpoint(model,input,init) {
  if (!supportsFetch(model) || !model.provider || init?.method!=="POST" ||
      init.dispatcher || init.agent || (typeof input!=="string" && !(input instanceof URL))) return
  const body=init.body
  if (!(typeof body==="string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body))) return
  try {
    const u=new URL(input)
    const base=new URL(model.baseUrl || (isCodex(model)?"https://chatgpt.com":""))
    if (u.protocol!=="https:" || u.origin!==base.origin || u.password || u.username || u.hash) return
    // Never put URL credentials, signed queries or dynamic routing data in a daemon.
    for (const key of u.searchParams.keys()) if (!["api-version","alt","beta"].includes(key)) return
    const h=new Headers(init.headers)
    if (h.has("host") || h.has("proxy-authorization") || h.has("cookie") ||
        [...h.keys()].some(k=>k.startsWith("x-pic-"))) return
    if (!["authorization","x-api-key","api-key","x-goog-api-key"].some(k=>h.get(k))) return
    return u.href
  } catch { return }
}
