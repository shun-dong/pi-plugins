import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hiddenEntries, planVisibility, visibilityType } from "../src/hide.ts";
import { installMovingLabels } from "../src/labels.ts";

function message(sm: SessionManager, content: string) {
  return sm.appendMessage({ role: "user", content, timestamp: Date.now() });
}

function labelHooks(sm: SessionManager) {
  const handlers = new Map<string, (event: object, ctx: object) => void>();
  installMovingLabels({
    on: handlers.set.bind(handlers),
    setLabel: sm.appendLabelChange.bind(sm),
  } as unknown as ExtensionAPI);
  return {
    start: (messageType = "user") => handlers.get("before_agent_start")!({ messageType }, { sessionManager: sm }),
    end: () => handlers.get("agent_settled")!({}, { sessionManager: sm }),
  };
}

test("a label follows the final tip, not the last event in the file or a distant ancestor", () => {
  const sm = SessionManager.inMemory();
  const run = labelHooks(sm);
  const root = message(sm, "root");
  sm.appendLabelChange(root, "main");
  sm.appendModelChange("test", "test");
  run.start();
  message(sm, "prompt");
  const tip = message(sm, "follow-up");
  sm.appendCustomEntry("usage-marker");
  run.end();
  assert.equal(sm.getLabel(root), undefined);
  assert.equal(sm.getLabel(tip), "main");
  run.start();
  const next = message(sm, "next");
  run.end();
  assert.equal(sm.getLabel(tip), undefined);
  assert.equal(sm.getLabel(next), "main");
  sm.branch(root);
  const side = message(sm, "side");
  sm.appendLabelChange(root, "bookmark");
  run.start();
  message(sm, "side again");
  run.end();
  assert.equal(sm.getLabel(next), "main");
  assert.equal(sm.getLabel(side), undefined);
  assert.equal(sm.getLabel(root), "bookmark");
});

test("no move on custom runs, no prompt, manual edits or a different branch", () => {
  for (const reason of ["custom", "empty", "renamed", "other", "conflict"]) {
    const sm = SessionManager.inMemory();
    const run = labelHooks(sm);
    const root = message(sm, "root");
    const from = message(sm, "from");
    sm.appendLabelChange(from, "feature");
    run.start(reason === "custom" ? "custom" : "user");
    if (reason === "other") sm.branch(root);
    const target = reason === "empty" ? sm.appendCustomEntry("meta") : message(sm, "run");
    if (reason === "renamed") sm.appendLabelChange(from, "edited");
    if (reason === "conflict") sm.appendLabelChange(target, "other");
    run.end();
    assert.equal(sm.getLabel(from), reason === "renamed" ? "edited" : "feature");
    assert.equal(sm.getLabel(target), reason === "conflict" ? "other" : undefined);
  }
});

function preview(sm: SessionManager, id: string) {
  const entries = sm.getEntries();
  return planVisibility(entries, hiddenEntries(entries), id);
}

test("hide follows only parentId across interleaved branches and keeps labels and summaries intact", () => {
  const sm = SessionManager.inMemory();
  const root = message(sm, "root");
  const anchor = message(sm, "branch");
  const child = message(sm, "child");
  const grandchild = message(sm, "grandchild");
  const summary = sm.branchWithSummary(root, "captured");
  sm.appendLabelChange(grandchild, "topic");
  const sibling = message(sm, "other");
  sm.branch(anchor);
  const second = message(sm, "second child");
  sm.branch(sibling);
  const before = sm.getEntries();
  const plan = preview(sm, anchor)!;
  assert.equal(plan.title, `Hide user #${anchor} and descendants?`);
  assert.deepEqual(plan.ids, new Set([anchor, child, grandchild, second]));
  assert.equal(plan.describe(3), "3 visible rows + 1 filtered record (4 prompts)");
  assert.deepEqual(sm.getEntries(), before);
  const id = sm.appendCustomEntry(visibilityType, plan.change);
  assert.deepEqual(sm.getEntries().slice(0, -1), before);
  assert.equal(sm.getEntry(id)?.parentId, sibling);
  assert.equal(sm.getLabel(grandchild), "topic");
  assert.deepEqual(preview(sm, anchor)?.change, { action: "unhide", ids: [...plan.ids] });
  assert.deepEqual(preview(sm, grandchild)?.ids, new Set([grandchild])); // fromId is not a child edge.
  assert.ok(!hiddenEntries(sm.getEntries()).has(summary));
  sm.branch(root);
  const undo = preview(sm, child)!;
  assert.deepEqual(undo.change, { action: "unhide", ids: [child, grandchild] });
  sm.appendCustomEntry(visibilityType, undo.change);
  assert.deepEqual(hiddenEntries(sm.getEntries()), new Set([anchor, second]));
  assert.deepEqual(preview(sm, anchor)!.ids, new Set([anchor, second]));
});

test("hide is persistent, append-only and does not change model context or hide later turns", t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-graph-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sm = SessionManager.create(dir, dir);
  const anchor = message(sm, "branch");
  const child = message(sm, "hidden but still in context");
  const file = sm.getSessionFile()!;
  const bytes = readFileSync(file);
  const context = sm.buildSessionProjection().messages;
  const plan = preview(sm, child)!;
  assert.deepEqual(plan.change, { action: "hide", ids: [child] });
  assert.deepEqual(readFileSync(file), bytes);
  sm.appendCustomEntry(visibilityType, plan.change);
  assert.deepEqual(readFileSync(file).subarray(0, bytes.length), bytes);
  assert.deepEqual(readdirSync(dir), [basename(file)]);
  const reopened = SessionManager.open(file);
  assert.deepEqual(reopened.buildSessionProjection().messages, context);
  const later = message(reopened, "after hide");
  reopened.branch(anchor);
  const fork = message(reopened, "fresh branch");
  assert.deepEqual(hiddenEntries(reopened.getEntries()), new Set([child]));
  const another = preview(reopened, anchor)!;
  assert.deepEqual(another.ids, new Set([anchor, later, fork]));
  reopened.appendCustomEntry(visibilityType, another.change);
  assert.deepEqual(preview(reopened, child)?.ids, new Set([child, later]));
  reopened.appendCustomEntry(visibilityType, preview(reopened, child)!.change);
  assert.deepEqual(hiddenEntries(reopened.getEntries()), new Set([anchor, fork]));
  reopened.appendCustomEntry(visibilityType, preview(reopened, anchor)!.change);
  assert.equal(hiddenEntries(SessionManager.open(file).getEntries()).size, 0);
});

test("nested hides restore independently, even across hidden metadata and user anchors", () => {
  const sm = SessionManager.inMemory();
  const root = message(sm, "root");
  const label = sm.appendLabelChange(root, "pinned");
  const child = message(sm, "nested");
  sm.appendCustomEntry(visibilityType, preview(sm, label)!.change);
  const later = message(sm, "new");
  const outer = preview(sm, root)!;
  assert.deepEqual(outer.ids, new Set([root, later]));
  sm.appendCustomEntry(visibilityType, outer.change);
  sm.appendCustomEntry(visibilityType, preview(sm, later)!.change);
  assert.deepEqual(hiddenEntries(sm.getEntries()), new Set([root, label, child]));
  sm.appendCustomEntry(visibilityType, preview(sm, label)!.change);
  assert.deepEqual(hiddenEntries(sm.getEntries()), new Set([root]));
  assert.equal(sm.getLabel(root), "pinned");
  assert.deepEqual(preview(sm, later)?.ids, new Set([later])); // Exclude visibility events.
  assert.equal(preview(sm, sm.getLeafId()!), undefined);
});

test("a visibility marker does not stop a label following the conversation", () => {
  const sm = SessionManager.inMemory();
  const run = labelHooks(sm);
  const root = message(sm, "root");
  const child = message(sm, "marked");
  sm.appendLabelChange(child, "main");
  sm.appendCustomEntry(visibilityType, preview(sm, root)!.change);
  run.start();
  const next = message(sm, "next");
  run.end();
  assert.equal(sm.getLabel(next), "main");
  assert.equal(sm.getLabel(child), undefined);
  assert.ok(!hiddenEntries(sm.getEntries()).has(next));
});

test("foreign or malformed extension metadata does not hide anything", () => {
  const sm = SessionManager.inMemory();
  message(sm, "root");
  const child = message(sm, "visible");
  sm.appendCustomEntry("other", { action: "hide", ids: [child] });
  sm.appendCustomEntry(visibilityType, { action: "hide", ids: [child, null] });
  sm.appendCustomEntry(visibilityType, null);
  sm.appendCustomEntry(visibilityType, { action: "unhide", ids: ["missing"] });
  assert.equal(hiddenEntries(sm.getEntries()).size, 0);
});
