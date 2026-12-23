import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type History = ExtensionContext["sessionManager"];

// A label write is itself an append. Do not mistake it (or other invisible
// bookkeeping between prompts) for the conversation node the user is on.
function tip(sm: History) {
  let entry = sm.getLeafEntry();
  while (entry) {
    if (sm.getLabel(entry.id) || entry.type === "branch_summary" || entry.type === "compaction" ||
        (entry.type === "message" && entry.message.role !== "system") ||
        (entry.type === "custom_message" && entry.display)) return entry;
    entry = entry.parentId ? sm.getEntry(entry.parentId) : undefined;
  }
}

export function installMovingLabels(pi: ExtensionAPI) {
  let pending: { id: string; label: string } | undefined;
  pi.on("before_agent_start", (event, ctx) => {
    const source = event.messageType === "user" && tip(ctx.sessionManager);
    const label = source && ctx.sessionManager.getLabel(source.id);
    pending = source && label ? { id: source.id, label } : undefined;
  });
  pi.on("agent_settled", (_event, ctx) => {
    const source = pending;
    pending = undefined;
    if (!source) return;
    const sm = ctx.sessionManager;
    const target = tip(sm);
    if (!target || sm.getLabel(target.id) || sm.getLabel(source.id) !== source.label) return;

    // Require a persisted prompt on the same path, not just a new log entry.
    let prompted = false;
    let entry = target;
    while (entry.id !== source.id) {
      if (entry.type === "message" && entry.message.role === "user") prompted = true;
      const parent = entry.parentId && sm.getEntry(entry.parentId);
      if (!parent) return;
      entry = parent;
    }
    if (!prompted) return;
    // Write the new pointer first so a failed write cannot lose the old one.
    pi.setLabel(target.id, source.label);
    pi.setLabel(source.id, undefined);
  });
}
