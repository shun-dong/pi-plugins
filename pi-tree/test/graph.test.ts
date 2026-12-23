import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { graphCell, layout } from "../src/graph.ts";

function node(id: string, parentId: string | null, fromId?: string): SessionEntry {
  const base = { id, parentId, timestamp: "2026-01-01T01:02:03Z" };
  return fromId ? { ...base, type: "branch_summary", fromId, summary: "merged" } :
    { ...base, type: "message", message: { role: "user", timestamp: 0, content: id } };
}

function draw(entries: SessionEntry[], visible = entries.map(e => e.id), order: "time" | "tree" = "time") {
  const g = layout(entries, new Set(visible), order);
  return g.rows.map(({ entry }, i) => g.lanes.map((_, col) => graphCell(g, i, col)).join("") + entry.id);
}

test("fork, crossing without joining, and merge through a hidden source", () => {
  const entries = [node("r", null), node("a", "r"), node("b", "a"), node("x", "r"),
    node("label", "x"), node("m", "a", "label")];
  assert.deepEqual(draw(entries, ["m", "x", "a", "b", "r"]), [
    "●─╮   r",
    "●─┼─╮ a",
    "● │ │ b",
    "  ● │ x",
    "  ╰─◆ m",
  ]);
  // Pi's active branch can put a summary above its source. Only order changes.
  assert.deepEqual(draw(entries, ["r", "a", "m", "b", "x"], "tree"), [
    "●─╮   r",
    "●─┼─╮ a",
    "◆ │ │ m",
    "│ │ ● b",
    "╰─●   x",
  ]);
  assert.deepEqual(draw(entries, ["r", "m"]), ["● r", "◆ m"]);
  assert.deepEqual(draw(entries, []), []);
});

test("multiple children join the same fork, finished lanes are reused", () => {
  assert.deepEqual(draw([node("r", null), node("a", "r"), node("b", "r"), node("c", "r"),
    node("d", "c"), node("e", "c")]), ["●─┬─╮ r", "● │ │ a", "  ● │ b", "╭───● c", "│   ● d", "●     e"]);
});

test("clock skew, ties, missing summary source and multiple roots", () => {
  const child = node("child", "root");
  child.timestamp = "2025-01-01T00:00:00.000Z";
  const other = node("other", null);
  other.timestamp = "2025-02-01T00:00:00.000Z";
  assert.deepEqual(draw([node("root", null), child, other, node("summary", "root", "deleted")]),
    ["●   child", "│ ● other", "●   root", "◆   summary"]);
});

test("long linear session does not grow new lanes or recurse", () => {
  const entries = Array.from({length: 12000}, (_, i) => node(String(i), i === 0 ? null : String(i - 1)));
  const graph = layout(entries, new Set(entries.map(e => e.id)));
  assert.equal(graph.lanes.length, 1);
  assert.equal(graph.rows.length, entries.length);
});

test("active nodes use hollow glyphs without changing connections or summary shape", () => {
  const entries = [node("r", null), node("a", "r"), node("b", "r"), node("s", "a", "b")];
  const graph = layout(entries, new Set(entries.map(e => e.id)));
  for (const [i, row] of graph.rows.entries()) {
    const cell = graphCell(graph, i, row.lane, true);
    assert.equal(cell[0], row.entry.type === "branch_summary" ? "◇" : "○");
    assert.equal(cell[1], graphCell(graph, i, row.lane)[1]);
  }
});
