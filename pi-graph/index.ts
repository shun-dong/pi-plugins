import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installMovingLabels } from "./src/labels.ts";
import { installTree } from "./src/tree.ts";

export default function piGraph(pi: ExtensionAPI) {
  installMovingLabels(pi);
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const { piGraph } = pi.getSettings() as { piGraph?: { defaultView?: unknown } };
    installTree(ctx, pi, piGraph?.defaultView === "time" ? "time" : "tree");
  });
}
