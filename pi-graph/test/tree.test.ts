import assert from "node:assert/strict";
import test from "node:test";
import { initTheme, SessionManager, TreeSelectorComponent, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, setKeybindings, stripTerminalSequences, visibleWidth,
  type Component, type TuiInputListener } from "@earendil-works/pi-tui";
import { installTree } from "../src/tree.ts";

function bind(sm: SessionManager) {
  const harness = {} as {
    focus?: Component;
    widget: Component & { dispose(): void };
    listener: TuiInputListener;
  };
  const tui = { getFocusedComponent: () => harness.focus, hasOverlay: () => false, requestRender() {} };
  const identity = (_token: string, text: string) => text;
  installTree({ mode: "tui", sessionManager: sm, hasUI: true, isIdle: () => true, hasPendingMessages: () => false, ui: {
    setWidget(_key: string, factory: (ui: object, theme: object) => typeof harness.widget) {
      harness.widget = factory(tui, { fg: identity, bg: identity });
    },
    onTerminalInput(fn: TuiInputListener) { harness.listener = fn; return () => {}; },
  } } as unknown as ExtensionContext, { appendEntry: sm.appendCustomEntry.bind(sm) });
  return harness;
}

test("Tab decorates only the focused Pi selector, retaining cursor, search, folding and native callbacks", () => {
  initTheme("dark");
  setKeybindings(new KeybindingsManager({ ...TUI_KEYBINDINGS,
    "app.tree.editLabel": { defaultKeys: "shift+l" },
    "app.tree.filter.labeledOnly": { defaultKeys: "ctrl+l" },
    "app.tree.foldOrUp": { defaultKeys: "ctrl+left" },
    "app.tree.unfoldOrDown": { defaultKeys: "ctrl+right" },
    "app.message.copy": { defaultKeys: "ctrl+x" },
  }));
  const sm = SessionManager.inMemory();
  const add = (content: string) => sm.appendMessage({ role: "user", content, timestamp: Date.now() });
  const root = add("root");
  const old = add("old 🌲");
  add("child");
  sm.branch(root);
  const current = add("new branch");
  let selected, copied;
  const tree = new TreeSelectorComponent(sm.getTree(), current, 24, id => { selected = id; }, () => {},
    (id, label) => sm.appendLabelChange(id, label));
  tree.onCopy = text => { copied = text; };
  const list = tree.getTreeList();
  const original = list.render;
  const harness = bind(sm);
  const { widget, listener } = harness;
  const tab = () => listener("\t");
  const toggleTime = () => listener("\x1bt");
  const hide = () => listener("\x1bc");
  const timestamp = /\d{2}-\d{2} \d{2}:\d{2}:\d{2}/;
  const text = () => stripTerminalSequences(list.render(90).join("\n"));
  const cursor = () => list.getSelectedNode()?.entry.id;
  assert.equal(tab(), undefined);
  assert.equal(toggleTime(), undefined);
  assert.equal(hide(), undefined);
  harness.focus = tree;
  const selectorText = (width = 180) => stripTerminalSequences(tree.render(width).join("\n"));
  const originalHelp = selectorText();
  assert.deepEqual(widget.render(180), []);
  assert.match(selectorText(), /cycle · tab time view · alt\+t time · alt\+c hide/);
  assert.match(text(), /○─╮/);
  assert.doesNotMatch(text(), /[├└•]/);
  assert.match(text(), /› ○ .*user: new branch/);
  assert.match(text(), /● .*user: old 🌲/);
  assert.match(text(), timestamp);
  assert.deepEqual(toggleTime(), { consume: true });
  listener("\x1b[116;3:3u"); // Kitty Alt+T release must not flip it back.
  assert.doesNotMatch(text(), timestamp);
  assert.equal(cursor(), current);
  assert.ok(text().indexOf("new branch") < text().indexOf("old"));
  assert.deepEqual(tab(), { consume: true });
  listener("\x1b[9;1:2u"); // Kitty Tab repeat
  assert.match(selectorText(), /cycle · tab tree view · alt\+t time · alt\+c hide/);
  assert.doesNotMatch(text(), timestamp);
  assert.deepEqual(toggleTime(), { consume: true });
  assert.match(text(), timestamp);
  assert.doesNotMatch(selectorText(), /tab time view/);
  assert.ok(text().indexOf("new branch") > text().indexOf("old"));
  assert.equal(cursor(), current);
  assert.match(text(), /○─╮/);
  assert.doesNotMatch(text(), /•/);
  assert.match(text(), /› .*○ .*user: new branch/);
  for (const width of [1, 6, 12, 24, 42, 78, 180]) {
    for (const line of list.render(width)) assert.ok(visibleWidth(line) <= width);
  }
  tree.handleInput("not-found");
  assert.equal(cursor(), undefined);
  assert.deepEqual(hide(), { consume: true });
  tree.handleInput("\x1b");
  tree.handleInput("old");
  assert.equal(cursor(), old);
  tab();
  assert.match(text(), /› ● .*user: old 🌲/); // Moving the cursor is not a branch change.
  assert.match(text(), timestamp);
  assert.equal(list.getSearchQuery(), "old");
  tab();
  tree.handleInput("\x18");
  assert.equal(copied, "old 🌲");
  tree.handleInput("\x1b");
  tree.handleInput("\x1b[1;5D");
  assert.doesNotMatch(text(), /child/);
  tab();
  assert.doesNotMatch(text(), /child/);
  tab();
  tree.handleInput("\x1b[1;5C");
  assert.match(text(), /child/);
  tree.handleInput("L");
  assert.doesNotMatch(selectorText(), /tab tree view/);
  assert.equal(tab(), undefined);
  assert.equal(toggleTime(), undefined);
  assert.equal(hide(), undefined);
  tree.handleInput("tag");
  tree.handleInput("\r");
  assert.equal(sm.getLabel(old), "tag");
  tree.handleInput("\x0c");
  assert.match(text(), /\[tag\]/);
  assert.doesNotMatch(text(), /child/);
  tree.handleInput("\r");
  assert.equal(selected, old);
  widget.dispose();
  assert.equal(list.render, original);
  assert.equal(selectorText().split("Type to search")[0], originalHelp.split("Type to search")[0]);
});

function selector(sm: SessionManager, selected: string, all = false) {
  initTheme("dark");
  setKeybindings(new KeybindingsManager({ ...TUI_KEYBINDINGS,
    "app.tree.filter.all": { defaultKeys: "ctrl+a" },
    "app.tree.filter.default": { defaultKeys: "ctrl+d" },
    "app.tree.filter.noTools": { defaultKeys: "ctrl+t" },
    "app.tree.filter.userOnly": { defaultKeys: "ctrl+u" },
    "app.tree.filter.labeledOnly": { defaultKeys: "ctrl+l" },
    "app.tree.foldOrUp": { defaultKeys: "ctrl+left" },
    "app.tree.unfoldOrDown": { defaultKeys: "ctrl+right" },
    "app.message.copy": { defaultKeys: "ctrl+x" },
  }));
  const harness = bind(sm);
  const { widget, listener } = harness;
  const tree = new TreeSelectorComponent(sm.getTree(), sm.getLeafId(), 22,
    () => assert.fail("unexpected navigation"), () => assert.fail("unexpected close"), undefined,
    selected, all ? "all" : "default");
  const render = () => stripTerminalSequences(tree.render(110).join("\n"));
  const cursor = () => tree.getTreeList().getSelectedNode()?.entry.id;
  const press = (key: string) => {
    if (!listener(key)?.consume) tree.handleInput(key);
  };
  harness.focus = tree;
  widget.render(110);
  return { harness, tree, render, press, cursor };
}

const hide = "\x1bc", all = "\x01", enter = "\r", escape = "\x1b", down = "\x1b[B", up = "\x1b[A";

test("preview permits browsing, pins its original anchor and only commits after rendering", () => {
  const sm = SessionManager.inMemory();
  const add = (content: string) => sm.appendMessage({ role: "user", content, timestamp: 0 });
  const root = add("root");
  const anchor = add("branch • literal");
  const child = add("first");
  const leaf = add("second");
  sm.branch(root);
  const sibling = add("other");
  const { tree, render, press, cursor, harness } = selector(sm, anchor);
  const before = sm.getEntries();
  assert.match(render(), /› +● .*user: branch • literal/);
  press(hide);
  press(enter); // An Enter before the preview was painted does not confirm.
  assert.deepEqual(sm.getEntries(), before);
  assert.match(render(), /Hide user #.* and descendants.*↑\/↓ browse.*enter confirm.*escape cancel/);
  for (const width of [16, 40, 80]) {
    for (const line of tree.render(width)) assert.ok(visibleWidth(line) <= width);
  }
  press(down);
  assert.equal(cursor(), child);
  press("\x1b[1;1:2B"); // Kitty movement repeats pass through to Pi.
  assert.equal(cursor(), leaf);
  press(up);
  assert.equal(cursor(), child);
  press("\x1b[5~");
  assert.equal(cursor(), root);
  press("\x1b[6~");
  assert.equal(cursor(), leaf);
  press("\t");
  press(down);
  assert.equal(cursor(), sibling);
  let copied;
  tree.onCopy = text => { copied = text; };
  press("\x18");
  assert.equal(copied, "other");
  press("\x1b[13;1:2u");
  assert.deepEqual(sm.getEntries(), before);
  assert.match(render(), new RegExp(`Hide user #${anchor} and descendants`));
  press(enter);
  press("\x1b[13;1:2u"); // A held Enter must not navigate after confirmation.
  assert.equal(cursor(), sibling);
  assert.doesNotMatch(render(), /branch • literal|first|second|Hide user/);
  assert.match(render(), /tab tree view/);
  assert.deepEqual(sm.getEntries().slice(0, -1), before);
  assert.equal(sm.getLeafEntry()?.parentId, sibling);
  press(all);
  assert.match(render(), /\[hidden\] user: branch • literal/);
  assert.match(render(), /\[hidden\] user: first/);
  assert.match(render(), /\[hidden\] user: second/);
  press(up);
  assert.equal(cursor(), leaf);
  assert.match(render(), /alt\+c unhide/);
  press(hide);
  assert.match(render(), /Unhide user #.*\?.*1 visible row/s);
  press(up);
  press(enter);
  assert.match(render(), /\[hidden\] user: first/);
  assert.doesNotMatch(render(), /\[hidden\] user: second/);
  press(hide);
  assert.match(render(), /Unhide user/);
  press(enter);
  assert.match(render(), /\[hidden\] user: branch • literal/);
  assert.doesNotMatch(render(), /\[hidden\] user: first/);
  press(up);
  assert.equal(cursor(), anchor);
  press(hide);
  assert.match(render(), /Unhide user/);
  press(enter);
  assert.doesNotMatch(render(), /\[hidden\]/);
  press(all);
  assert.match(render(), /user: first.*user: second/s);
  harness.widget.dispose();
});

test("live preview counts follow search, filtering and folds; cancel and focus loss never write", () => {
  const sm = SessionManager.inMemory();
  const add = (content: string) => sm.appendMessage({ role: "user", content, timestamp: 0 });
  const root = add("root");
  const child = add("nested");
  sm.appendLabelChange(child, "tag");
  add("leaf");
  const before = sm.getEntries();
  const { harness, tree, render, press, cursor } = selector(sm, root);
  press(hide);
  assert.match(render(), /3 visible rows \+ 1 filtered record/);
  press("\x1b[1;5D");
  assert.match(render(), /1 visible row \+ 3 filtered records/);
  press("\x1b[1;5C");
  press(all);
  assert.match(render(), /4 visible rows/);
  press("nested");
  assert.match(render(), /1 visible row \+ 3 filtered records/);
  press(escape);
  press("\x1b[27;1:2u"); // A held Escape must not clear the search either.
  assert.equal(cursor(), child);
  assert.match(render(), /Type to search: nested/);
  assert.match(render(), /\[all\]/);
  press(escape);
  press(hide);
  assert.match(render(), /Hide user/);
  harness.focus = undefined;
  harness.widget.render(100);
  harness.focus = tree;
  harness.widget.render(100);
  assert.doesNotMatch(render(), /Hide user/);
  assert.equal(harness.listener(enter), undefined);
  assert.deepEqual(sm.getEntries(), before);
  harness.widget.dispose();
  assert.match(render(), /• user: root/); // Pi's original path markers are restored.
});

test("all other filters omit hidden entries even on reopening; All restores and keeps native navigation", () => {
  const sm = SessionManager.inMemory();
  const add = (content: string) => sm.appendMessage({ role: "user", content, timestamp: 0 });
  const root = add("root");
  const child = add("secret");
  sm.appendLabelChange(child, "topic");
  add("later");
  const initial = selector(sm, child);
  initial.press(hide);
  initial.render();
  initial.press(down);
  initial.press(enter);
  assert.equal(initial.cursor(), root);
  initial.harness.widget.dispose();
  const reopened = selector(sm, sm.getLeafId()!);
  const { press, render, cursor } = reopened;
  assert.equal(cursor(), root);
  for (const filter of ["\x04", "\x14", "\x15", "\x0c"]) {
    press(filter);
    assert.doesNotMatch(render(), /secret|later|topic/);
    press("\t");
    assert.doesNotMatch(render(), /secret|later|topic/);
  }
  assert.match(render(), /No entries found/);
  press("secret");
  press(all);
  assert.equal(cursor(), child);
  assert.match(render(), /\[hidden\] \[topic\] user: secret/);
  press(escape);
  press(all);
  assert.equal(cursor(), root);
  reopened.harness.widget.dispose();
  const fromAll = selector(sm, child, true);
  assert.doesNotMatch(fromAll.render(), /pi-graph\/visibility/);
  assert.match(fromAll.render(), /alt\+c unhide/);
  fromAll.press(hide);
  assert.match(fromAll.render(), /Unhide user.*3 visible rows/s);
  fromAll.press(enter);
  fromAll.press(all);
  assert.match(fromAll.render(), /\[topic\] user: secret/);
  fromAll.harness.widget.dispose();
});

test("a single root can be hidden and recovered from an empty tree through All", () => {
  const sm = SessionManager.inMemory();
  const root = sm.appendMessage({ role: "user", content: "only row", timestamp: 0 });
  const { press, render, cursor, harness } = selector(sm, root);
  press(hide);
  assert.match(render(), /Hide user #.*\?.*1 visible row \(1 prompt\)/s);
  press(enter);
  assert.equal(cursor(), undefined);
  assert.match(render(), /No entries found/);
  press(all);
  assert.equal(cursor(), root);
  assert.match(render(), /\[hidden\] user: only row/);
  press(hide);
  assert.match(render(), /Unhide user #.*\?.*1 visible row \(1 prompt\)/s);
  press(enter);
  press(all);
  assert.equal(cursor(), root);
  assert.match(render(), /user: only row/);
  assert.doesNotMatch(render(), /\[hidden\]/);
  harness.widget.dispose();
});
