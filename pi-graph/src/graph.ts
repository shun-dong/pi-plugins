import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface GraphRow {
  entry: SessionEntry;
  lane: number;
  left: number;
  right: number;
  up: number[];
  down: number[];
}

interface Span { start: number; end: number }
export interface Graph {
  rows: GraphRow[];
  lanes: Span[][];
}

export type Order = "tree" | "time";

/** `visible` is in Pi's filtered tree order. Resolve hidden parents in log order
 * before arranging the rows, including a summary's often-hidden source label. */
export function layout(entries: SessionEntry[], visible: Set<string>, order: Order = "time"): Graph {
  const nearest = new Map<string, string>();
  const shown = new Map<string, SessionEntry>();
  for (const entry of entries) {
    if (visible.has(entry.id)) {
      nearest.set(entry.id, entry.id);
      shown.set(entry.id, entry);
    } else if (entry.parentId) {
      const parent = nearest.get(entry.parentId);
      if (parent) nearest.set(entry.id, parent);
    }
  }

  // Tree order prioritizes the active branch. Time order breaks ties by log order.
  const nodes = order === "tree"
    ? Array.from(visible, id => shown.get(id)).filter(entry => entry !== undefined)
    : [...shown.values()];
  if (order === "time") {
    const time = (entry: SessionEntry) => Date.parse(entry.timestamp) || 0;
    nodes.sort((a, b) => time(a) - time(b));
  }
  const index = new Map(nodes.map((entry, i) => [entry.id, i]));
  const targets = nodes.map((): number[] => []);
  for (const [i, entry] of nodes.entries()) {
    const parents = new Set([nearest.get(entry.parentId ?? "")]);
    if (entry.type === "branch_summary") parents.add(nearest.get(entry.fromId));
    for (const parent of parents) {
      const j = parent && index.get(parent);
      // A summary can precede its source in tree order. Route either way.
      if (typeof j === "number" && i !== j) targets[Math.min(i, j)].push(Math.max(i, j));
    }
  }

  // Reserve a vertical lane for each live edge. Only the node's own lane may
  // end and restart on the same row: no ambiguous four-way junctions.
  const lanes: Span[][] = [];
  const busy: boolean[] = [];
  let free = 0;
  function reserve() {
    const lane = free;
    lanes[lane] ??= [];
    busy[lane] = true;
    while (busy[free]) free++;
    return lane;
  }
  function release(lane: number) {
    busy[lane] = false;
    free = Math.min(free, lane);
  }

  const incoming = nodes.map((): number[] => []);
  const rows = nodes.map((entry, i) => {
    const up = incoming[i];
    const lane = up[0] ?? reserve();
    let left = lane, right = lane;
    const down = targets[i].map((end, k) => {
      const col = k === 0 ? lane : reserve();
      lanes[col].push({ start: i, end });
      incoming[end].push(col);
      return col;
    });
    for (const col of [...up, ...down]) {
      left = Math.min(col, left);
      right = Math.max(col, right);
    }
    for (const col of up) if (col !== lane) release(col);
    if (!down.length) release(lane);
    return { entry, lane, left, right, up, down };
  });
  return { rows, lanes };
}

// Keep intervals, not a potentially quadratic rectangle of terminal cells.
function passesThrough(spans: Span[], row: number): boolean {
  let lo = 0, hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid].end <= row) lo = mid + 1;
    else hi = mid;
  }
  return lo < spans.length && spans[lo].start < row;
}

/** Two terminal cells per lane. ┼ is a bridge, not a junction. */
export function graphCell(graph: Graph, i: number, col: number, active = false): string {
  const { entry, lane, left, right, up, down } = graph.rows[i];
  const between = left < col && col < right;
  let glyph: string;
  if (col === lane) {
    const summary = entry.type === "branch_summary";
    glyph = summary ? (active ? "◇" : "◆") : (active ? "○" : "●");
  } else if (up.includes(col)) glyph = between ? "┴" : col < lane ? "╰" : "╯";
  else if (down.includes(col)) glyph = between ? "┬" : col < lane ? "╭" : "╮";
  else if (passesThrough(graph.lanes[col], i)) glyph = between ? "┼" : "│";
  else glyph = between ? "─" : " ";
  return glyph + (left <= col && col < right ? "─" : " ");
}
