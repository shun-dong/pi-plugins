import type { CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export const visibilityType = "@kaelvio/pi-graph/visibility";
type Change = { action: "hide" | "unhide"; ids: string[] };

export function isVisibility(entry: SessionEntry): entry is CustomEntry & { customType: typeof visibilityType } {
  return entry.type === "custom" && entry.customType === visibilityType;
}

/** Visibility is session-wide, like Pi labels. Later edits win per entry. */
export function hiddenEntries(entries: SessionEntry[]) {
  const hidden = new Set<string>();
  for (const entry of entries) {
    if (!isVisibility(entry)) continue;
    const change = entry.data as Partial<Change> | undefined;
    if ((change?.action !== "hide" && change?.action !== "unhide") ||
      !Array.isArray(change.ids) || !change.ids.every(id => typeof id === "string")) continue;
    for (const id of change.ids) {
      if (change.action === "hide") hidden.add(id);
      else hidden.delete(id);
    }
  }
  return hidden;
}

function quantity(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** Both actions include the selected row and its existing descendants.
 * Snapshot IDs so future turns, even under a hidden tip, stay visible. */
export function planVisibility(entries: SessionEntry[], hidden: ReadonlySet<string>, anchorId: string) {
  const anchor = entries.find(e => e.id === anchorId);
  if (!anchor || isVisibility(anchor) || anchor.type === "usage") return;
  const unhide = hidden.has(anchorId);
  const subtree = new Set<string>();
  const ids = new Set<string>();
  let prompts = 0, toolResults = 0;
  for (const entry of entries) {
    // Parents precede children in the log. Traverse through hidden rows and
    // metadata, never through summary fromId links, timestamps or screen order.
    if (entry.id !== anchorId && (!entry.parentId || !subtree.has(entry.parentId))) continue;
    subtree.add(entry.id);
    if (isVisibility(entry) || entry.type === "usage" || hidden.has(entry.id) !== unhide) continue;
    ids.add(entry.id);
    if (entry.type === "message" && entry.message.role === "user") prompts++;
    if (entry.type === "message" && entry.message.role === "toolResult") toolResults++;
  }
  const change: Change = { action: unhide ? "unhide" : "hide", ids: [...ids] };
  const kind = anchor.type === "message" ? anchor.message.role : anchor.type;
  const target = `${kind} #${anchorId}`;
  const title = `${unhide ? "Unhide" : "Hide"} ${target}${ids.size > 1 ? " and descendants" : ""}?`;
  const details = [quantity(prompts, "prompt")];
  if (toolResults) details.push(quantity(toolResults, "tool result"));
  function describe(visible: number) {
    const filtered = ids.size - visible;
    return quantity(visible, "visible row") + (filtered ? ` + ${quantity(filtered, "filtered record")}` : "") +
      ` (${details.join(", ")})`;
  }
  return { anchorId, ids, change, title, describe };
}
