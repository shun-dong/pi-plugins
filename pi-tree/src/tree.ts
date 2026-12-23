import type { ExtensionAPI, ExtensionContext, SessionEntry, SessionTreeNode, Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, isKeyRelease, isKeyRepeat, matchesKey, sliceByColumn, stripTerminalSequences,
  truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type TUI } from "@earendil-works/pi-tui";
import { graphCell, layout, type Graph, type Order } from "./graph.ts";
import { hiddenEntries, isVisibility, planVisibility, visibilityType } from "./hide.ts";

// Pi 1.10 exposes TreeSelectorComponent.getTreeList(), but not a view/sort
// extension point. Keep the compatibility boundary local to the focused list.
interface FlatNode {
  node: SessionTreeNode;
  indent: number;
  showConnector: boolean;
}
interface TreeList {
  filteredNodes: FlatNode[];
  selectedIndex: number;
  maxVisibleLines: number;
  getSelectedNode(): SessionTreeNode | undefined;
  activePathIds: Set<string>;
  filterMode: string;
  recalculateVisualStructure(): void;
  applyFilter(): void;
  render(width: number): string[];
}

interface TreeSelector extends Component {
  getTreeList(): Partial<TreeList>;
  children?: Component[];
  searchLine?: Component;
}

function focusedTree(tui: TUI) {
  const focus = (tui as TUI & { getFocusedComponent?(): Component | null }).getFocusedComponent?.();
  if (focus && "getTreeList" in focus && typeof focus.getTreeList === "function") {
    return focus as TreeSelector;
  }
}

function compatible(list: Partial<TreeList> | undefined): list is TreeList {
  return Array.isArray(list?.filteredNodes) && Number.isInteger(list.selectedIndex) && list.activePathIds instanceof Set &&
    typeof list.getSelectedNode === "function" && typeof list.filterMode === "string" &&
    typeof list.recalculateVisualStructure === "function" &&
    Number.isInteger(list.maxVisibleLines) && typeof list.applyFilter === "function" &&
    typeof list.render === "function" && list.filteredNodes.every(row =>
      typeof row.node?.entry?.id === "string" && typeof row.indent === "number" &&
      typeof row.showConnector === "boolean");
}

const colors = ["accent", "success", "warning", "customMessageLabel", "borderAccent"] as const;
const pad = (n: number) => String(n).padStart(2, "0");
function clock(timestamp: string, width: number) {
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return " ".repeat(width);
  const date = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} `;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} `;
  return width === 15 ? date + time : width === 9 ? time : "";
}

interface View {
  order: Order;
  showTime: boolean;
  hidden: ReadonlySet<string>;
  preview?: NonNullable<ReturnType<typeof planVisibility>> & { shown: boolean; visible: number };
}

function countPreview(view: View, list: TreeList) {
  const { preview } = view;
  if (preview) preview.visible = list.filteredNodes.filter(row => preview.ids.has(row.node.entry.id)).length;
}

/** Keep Pi's cursor, labels, message formatting and footer. */
function renderGraph(list: TreeList, native: TreeList["render"], graph: Graph, theme: Theme, width: number,
  view: View, activePath: ReadonlySet<string>) {
  if (!graph.rows.length || width < 7) return native.call(list, width);
  const selected = Math.min(graph.rows.length - 1, Math.max(0, list.selectedIndex));
  const start = Math.max(0, Math.min(selected - Math.floor(list.maxVisibleLines / 2),
    graph.rows.length - list.maxVisibleLines));
  const count = Math.min(graph.lanes.length, Math.max(1, Math.floor(width / 6)));
  const offset = Math.max(0, Math.min(graph.lanes.length - count, graph.rows[selected].lane - Math.floor(count / 2)));
  const timeWidth = !view.showTime ? 0 : width >= 76 ? 15 : width >= 42 ? 9 : 0;
  const bodyWidth = width - 2 * count - timeWidth;
  const lines = native.call(list, bodyWidth);
  // Native TreeList uses a fixed two-column selection gutter, then the row body.
  return lines.map((line, n) => {
    if (n === lines.length - 1) return line;
    const row = graph.rows[start + n];
    const id = row.entry.id;
    const active = activePath.has(id);
    const hidden = view.hidden.has(id);
    const { preview } = view;
    const tint = preview?.ids.has(id) ? (preview.change.action === "hide" ? "error" : "success") :
      hidden ? "dim" : undefined;
    let prefix = "";
    for (let col = offset; col < offset + count; col++) {
      const cell = graphCell(graph, start + n, col, active);
      // Crossing lanes can belong to other branches.
      prefix += theme.fg(tint && col === row.lane ? tint : colors[col % colors.length], cell);
    }
    if (timeWidth) prefix += theme.fg(tint ?? "muted", clock(row.entry.timestamp, timeWidth));
    const cursor = sliceByColumn(line, 0, 2, true);
    let body = sliceByColumn(line, 2, bodyWidth - 2, true);
    if (tint) body = theme.fg(tint, (hidden ? "[hidden] " : "") + stripTerminalSequences(body));
    if (start + n === selected) {
      prefix = theme.bg("selectedBg", prefix);
      if (tint) body = theme.bg("selectedBg", body);
    }
    return truncateToWidth(`${cursor}\x1b[0m${prefix}${body}`, width, "");
  });
}

/** Both orders use the same graph. Keep Pi's original rows and branch maps
 * intact so native filtering, folding and selection still use the real tree. */
function attachGraph(list: TreeList, entries: SessionEntry[], theme: Theme, view: View) {
  const nativeRender = list.render;
  const nativeFilter = list.applyFilter;
  const nativeStructure = list.recalculateVisualStructure;
  view.hidden = hiddenEntries(entries);
  // Filter after Pi's search/folds but before it builds branch navigation maps
  // and finds the closest visible ancestor. Keep the full ancestry for both.
  list.recalculateVisualStructure = () => {
    const all = list.filterMode === "all";
    if (all || view.hidden.size) {
      list.filteredNodes = list.filteredNodes.filter(({ node: { entry } }) =>
        !isVisibility(entry) && (all || !view.hidden.has(entry.id)));
    }
    nativeStructure.call(list);
  };
  if (view.hidden.size || list.filterMode === "all") nativeFilter.call(list);
  let treeRows = list.filteredNodes;
  let graph: Graph;

  function replace(rows: FlatNode[]) {
    const selected = list.filteredNodes[list.selectedIndex]?.node;
    list.filteredNodes = rows;
    list.selectedIndex = Math.max(0, rows.findIndex(row => row.node === selected));
  }
  function rebuild() {
    const visible = new Map(treeRows.map(row => [row.node.entry.id, row]));
    graph = layout(entries, new Set(visible.keys()), view.order);
    if (graph.rows.length !== treeRows.length) return false;
    // Pi still renders the rest of each row, but not its own indentation/lines.
    replace(graph.rows.map(({ entry }) => ({ ...visible.get(entry.id)!, indent: 0, showConnector: false })));
    return true;
  }
  function restore() {
    list.recalculateVisualStructure = nativeStructure;
    list.applyFilter = nativeFilter;
    list.render = nativeRender;
    nativeFilter.call(list);
  }

  if (!rebuild()) { restore(); return; }
  list.applyFilter = () => {
    nativeFilter.call(list);
    treeRows = list.filteredNodes;
    countPreview(view, list);
    if (!rebuild()) restore();
  };
  // Move Pi's path indicator into the node, without stripping literal bullets
  // from message text or making the native renderer reserve marker columns.
  const noMarkers = new Set<string>();
  list.render = width => {
    const active = list.activePathIds;
    list.activePathIds = noMarkers;
    try {
      return renderGraph(list, nativeRender, graph, theme, width, view, active);
    } finally {
      list.activePathIds = active;
    }
  };
  return { list, entries, rebuild, restore };
}

// Pi 1.10 places TreeHelp immediately before SearchLine. Extend its last
// shortcut row, leaving Pi in charge of the bindings, styling and wrapping.
function addHints(tree: TreeSelector, list: TreeList, theme: Theme, view: View) {
  const { children, searchLine } = tree;
  if (!children || !searchLine) return;
  const help = children[children.indexOf(searchLine) - 1];
  if (!help) return;
  const native = help.render;
  help.render = width => {
    const { preview } = view;
    if (preview && tree.capturesViewportInput && width > 0) {
      const kb = getKeybindings();
      const up = kb.getKeys("tui.select.up")[0];
      const down = kb.getKeys("tui.select.down")[0];
      const browse = [up === "up" ? "↑" : up, down === "down" ? "↓" : down].filter(Boolean).join("/");
      const confirm = kb.getKeys("tui.select.confirm")[0];
      const cancel = kb.getKeys("tui.select.cancel")[0];
      const all = kb.getKeys("app.tree.filter.all")[0];
      const color = preview.change.action === "hide" ? "error" : "success";
      const actions = [browse && `${browse} browse`, confirm && `${confirm} confirm`, cancel && `${cancel} cancel`];
      const lines = [
        `  ${theme.fg(color, preview.title)} · ${theme.fg("muted", actions.filter(Boolean).join(" · "))}`,
        `  ${theme.fg(color, preview.describe(preview.visible))} · ${theme.fg("muted", all ? `${all} all` : "all filter")}`,
      ];
      preview.shown = true;
      return lines.flatMap(line => wrapTextWithAnsi(line, width));
    }
    const lines = [...native.call(help, width)];
    if (!tree.capturesViewportInput || !lines.length || width < 1) return lines;
    const id = list.getSelectedNode()?.entry.id;
    const unhide = id && view.hidden.has(id);
    for (const item of [view.order === "time" ? "tab tree view" : "tab time view", "alt+t time",
      unhide ? "alt+c unhide" : "alt+c hide"]) {
      const suffix = ` · ${item}`;
      if (visibleWidth(lines.at(-1)!) + visibleWidth(suffix) <= width) {
        lines[lines.length - 1] += theme.fg("muted", suffix);
      } else {
        const next = visibleWidth(item) + 2 <= width ? `  ${item}` : item;
        lines.push(...wrapTextWithAnsi(theme.fg("muted", next), width));
      }
    }
    return lines;
  };
  return () => { help.render = native; };
}

export function installTree(ctx: ExtensionContext, pi: Pick<ExtensionAPI, "appendEntry">, defaultOrder: Order = "tree") {
  if (ctx.mode !== "tui") return;
  ctx.ui.setWidget("@kaelvio/pi-graph", (tui, theme) => {
    const view: View = { order: defaultOrder, showTime: true, hidden: new Set() };
    let attached: TreeSelector | undefined;
    let restoreHelp: (() => void) | undefined;
    let graph: ReturnType<typeof attachGraph>;

    function detach() {
      view.preview = undefined;
      graph?.restore();
      restoreHelp?.();
      graph = restoreHelp = attached = undefined;
    }
    function syncFocus() {
      const tree = focusedTree(tui);
      if (tree !== attached || !tree?.capturesViewportInput) view.preview = undefined;
      if (tree !== attached && (tree || !tui.hasOverlay())) {
        detach();
        attached = tree;
        if (tree) {
          view.order = defaultOrder;
          const list = tree.getTreeList();
          if (compatible(list)) graph = attachGraph(list, ctx.sessionManager.getEntries(), theme, view);
          if (graph) restoreHelp = addHints(tree, graph.list, theme, view);
        }
      }
      return tree;
    }

    const unsubscribe = ctx.ui.onTerminalInput(data => {
      const toggleOrder = matchesKey(data, "tab");
      const toggleTime = matchesKey(data, "alt+t");
      const hide = matchesKey(data, "alt+c");
      // A held Enter or Escape must not navigate or close the tree after a
      // preview finishes. Only consume repeats of one-shot actions.
      const repeat = isKeyRepeat(data);
      const selection = (view.preview || (attached && repeat)) && getKeybindings();
      const cancel = selection && selection.matches(data, "tui.select.cancel");
      const confirm = selection && selection.matches(data, "tui.select.confirm");
      // Pass movement (including repeats), paging, copy, search, filters and
      // folds to Pi. Browsing never retargets the pinned preview.
      if (!hide && !toggleOrder && !toggleTime && !cancel && !confirm) return;
      if (!syncFocus()?.capturesViewportInput || !graph) return;
      if (repeat || isKeyRelease(data)) return { consume: true };
      const { list, entries } = graph;
      if (cancel) {
        view.preview = undefined;
      } else if (confirm && view.preview?.shown) {
        const { change } = view.preview;
        view.preview = undefined;
        try {
          pi.appendEntry(visibilityType, change);
          view.hidden = hiddenEntries(ctx.sessionManager.getEntries());
          list.applyFilter();
        } catch (err) {
          ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
        }
      } else if (hide && !view.preview && restoreHelp) {
        const id = list.getSelectedNode()?.entry.id;
        if (id) {
          const plan = planVisibility(entries, view.hidden, id);
          if (plan) {
            view.preview = { ...plan, shown: false, visible: 0 };
            countPreview(view, list);
          } else ctx.ui.notify("This entry cannot be hidden.", "info");
        }
      } else if (toggleOrder) {
        view.order = view.order === "tree" ? "time" : "tree";
        graph.rebuild();
      } else if (toggleTime) {
        view.showTime = !view.showTime;
      }
      tui.requestRender();
      return { consume: true };
    });
    return {
      // Observe focus before the selector renders, without adding a widget row.
      render() { syncFocus(); return []; },
      invalidate() {},
      dispose() { unsubscribe(); detach(); },
    };
  }, { placement: "aboveEditor" });
}
