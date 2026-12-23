import { untilAborted } from './cancel.js';
import { Container, matchesKey, SelectList, SettingsList, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { DynamicBorder } from '@earendil-works/pi-coding-agent';
import { commandInput } from './command-input.js';
import { editCommand } from './matching.js';
import { commandHint, printable, singleLine } from './notation.js';

export const scopes = ['Session', 'Project', 'Global'];
const remember = 'Remember command', expand = 'Expand sandbox';

export async function pickApproval(ctx, title, details, original, expandable, signal, proposal = false) {
  signal.throwIfAborted();
  const actions = proposal ? ['Deny', remember] : ['Deny', 'Allow once', remember, expand];
  const target = original.match.command;
  details = printable(details) + (proposal ? '' : '\nCommand: ' + target);
  let draft = original;
  if (ctx.mode !== 'tui') {
    const select = (heading, options) => untilAborted(ctx.ui.select(heading, options, { signal, blockedKind: 'permission' }), signal);
    const options = actions.filter(a => a !== expand || expandable);
    const action = await select(title + '\n' + details, options);
    if (!options.includes(action) || signal.aborted) return;
    if (action !== remember && action !== expand) return { action };
    for (;;) {
      const edit = 'Edit command match…', editable = !proposal && action === remember;
      const scope = await select(action + '\n' + details + (editable ? '\nMatch: ' + draft.match.command : ''),
        [...scopes, ...(editable ? [edit] : [])]);
      if (signal.aborted || !scope) return;
      if (scopes.includes(scope)) return { action, scope, rule: draft };
      if (scope !== edit || !editable) return;
      const text = await untilAborted(ctx.ui.editor('Match command\n' + commandHint, draft.match.command), signal);
      signal.throwIfAborted();
      if (text !== undefined) try { draft = editCommand(original, text, true); } catch (error) { ctx.ui.notify(singleLine(error.message), 'error'); }
    }
  }
  return ctx.ui.custom((tui, theme, keys, done) => {
    let selected = 0, offset = 0, page = 1, wrappedWidth, lines = [], finished = false;
    const scopeIndex = actions.map(() => 0);
    let editor, focused = false;
    function edit() {
      editor = commandInput(keys, theme, { initial: draft.match.command, approving: true,
        parse: text => editCommand(original, text, true), summary: 'Command: ' + target }, value => {
        if (value) { draft = value; wrappedWidth = undefined; }
        editor = undefined;
      });
      editor.focused = focused;
    }
    function finish(value) {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', cancel);
      done(value);
    }
    const cancel = () => finish();
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    return {
      get focused() { return focused; },
      set focused(value) { focused = value; if (editor) editor.focused = value; },
      capturesViewportInput: true,
      dispose: cancel,
      invalidate() { wrappedWidth = undefined; },
      render(width) {
        const height = Math.max(1, tui.terminal.rows), clip = text => truncateToWidth(text, width, '…');
        const match = draft.match.command;
        const prefix = width >= 4 ? '│ ' : '';
        if (width !== wrappedWidth) {
          lines = wrapTextWithAnsi(details + (draft !== original ? '\nRemember command match: ' + match : ''), Math.max(width - prefix.length, 1));
          wrappedWidth = width;
        }
        // Separate the match from the contiguous choices. Reserve a scrollable
        // request area and the active choice even on a short terminal.
        const strip = editor ? editor.render(width, height >= 10 ? 3 : height >= 5 ? 2 : 1) :
          height >= 7 ? [theme.fg('muted', clip('Match  ' + match))] : [];
        const room = height - strip.length;
        const heading = room >= actions.length + 3, footer = room >= 4;
        const count = Math.min(actions.length, Math.max(0, room - Number(heading) - Number(footer) - Number(room > 1)));
        page = room - count - Number(heading) - Number(footer);
        offset = Math.max(0, Math.min(offset, lines.length - page));
        const start = Math.max(0, selected - count + 1);
        const result = heading ? [theme.bold(clip(title))] : [];
        result.push(...lines.slice(offset, offset + page).map(s => clip(prefix + s)), ...strip);
        for (let i = start; i < start + count; i++) {
          const action = actions[i];
          const scope = action === expand && !expandable ? 'unavailable' : scopes[scopeIndex[i]];
          const label = action + (action === remember || action === expand ? ` [${scope}]` : '');
          result.push(i === selected ? theme.fg('accent', clip('→ ' + label)) : clip('  ' + label));
        }
        const pos = lines.length > page ? `PgUp/PgDn ${offset + 1}–${offset + page}/${lines.length} · ` : '';
        const active = actions[selected];
        const controls = (active === remember && !proposal ? 'Tab edit · ' : '') +
          (active === remember || active === expand && expandable ? 'Space scope · ' : '');
        if (footer) result.push(theme.fg('muted', clip(editor ? editor.hint() : controls + pos + '↑↓ choose · Enter select · Esc deny')));
        return result;
      },
      handleInput(data) {
        if (finished) return;
        const action = actions[selected];
        if (keys.matches(data, 'tui.select.pageDown')) offset += page;
        else if (keys.matches(data, 'tui.select.pageUp')) offset -= page;
        else if (editor) editor.handleInput(data);
        else if (keys.matches(data, 'tui.select.cancel')) return cancel();
        else if (keys.matches(data, 'tui.select.confirm') || data === '\n') {
          if (action === expand && !expandable) return;
          return finish({ action, scope: action === remember || action === expand ? scopes[scopeIndex[selected]] : undefined, rule: draft });
        } else if (matchesKey(data, 'space') && (action === remember || (action === expand && expandable))) {
          scopeIndex[selected] = (scopeIndex[selected] + 1) % scopes.length;
        } else if (matchesKey(data, 'tab') && action === remember && !proposal) edit();
        else if (matchesKey(data, 'home')) offset = 0;
        else if (matchesKey(data, 'end')) offset = lines.length;
        else if (keys.matches(data, 'tui.select.down') || data === 'j') selected = Math.min(actions.length - 1, selected + 1);
        else if (keys.matches(data, 'tui.select.up') || data === 'k') selected = Math.max(0, selected - 1);
        tui.requestRender();
      },
    };
  }, { overlay: true, overlayOptions: { width: '100%', anchor: 'bottom-center' }, blocked: { kind: 'permission', message: title } });
}

// Pi owns selection, layout, focus and the terminal diff. A page lives until
// Back, not until the first value change. Nested dialogs sit above this page.
function livePage(ctx, title, current, build) {
  return ctx.ui.custom((tui, theme, keys, done) => {
    let closed = false, busy = false, backPending = false;
    function finish(result) { if (!closed) { closed = true; done(result); } }
    const back = () => finish('leave');
    function fail(error) {
      if (!closed) { ctx.ui.notify(singleLine(error.message), 'error'); finish(); }
    }
    function run(action, refresh) {
      if (closed || busy) return;
      if (!current()) return finish();
      busy = true;
      const complete = result => {
        busy = false;
        if (closed) return;
        if (!current()) return finish();
        if (result === 'close') return back();
        if (backPending) return back();
        refresh();
      };
      try {
        const result = action();
        if (result?.then) result.then(value => { complete(value); if (!closed) tui.requestRender(); }).catch(fail);
        else complete(result); // A second key in the same input batch sees the new value.
      } catch (error) { fail(error); }
    }
    const list = build(tui, theme, run, back, keys);
    const view = new Container(), body = new Container(), border = () => new DynamicBorder(s => theme.fg('border', s));
    body.addChild({ render: width => [theme.fg('accent', theme.bold(truncateToWidth(title, width)))], invalidate() {} });
    body.addChild(list);
    if (list.hint) body.addChild({ render: width => wrapTextWithAnsi(theme.fg('dim', list.hint()), width), invalidate() {} });
    let lastWidth, lastHeight, used = 0;
    view.addChild(border());
    view.addChild({ invalidate: () => body.invalidate(), handleMouse: e => body.handleMouse(e), render(width) {
      // Disappearing rows and shorter hints must not trigger clearOnShrink.
      if (lastWidth !== width || lastHeight !== tui.terminal.rows) { used = 0; lastWidth = width; lastHeight = tui.terminal.rows; }
      const lines = body.render(width);
      used = Math.max(used, lines.length);
      return used === lines.length ? lines : lines.concat(Array(used - lines.length).fill(''));
    } });
    view.addChild(border());
    function ready() { if (!closed && !current()) finish(); return !closed && !busy; }
    let focused = false;
    Object.defineProperty(view, 'focused', { get: () => focused, set(value) { focused = value; list.focused = value; } });
    view.capturesViewportInput = true;
    view.handleInput = data => {
      if (ready() || (!closed && list.editing)) { list.handleInput(data); if (!closed) tui.requestRender(); }
      else if (!closed && keys.matches(data, 'tui.select.cancel')) backPending = true;
    };
    const mouse = view.handleMouse.bind(view);
    view.handleMouse = e => ready() ? mouse(e) : undefined;
    view.dispose = () => { closed = true; list.dispose?.(); }; // Pi tearing down a view is not a user Back.
    return view;
  });
}

const next = (values, current) => values[(values.indexOf(current) + 1) % values.length];
export async function settingsPage(ctx, title, getRows, change, current) {
  if (ctx.mode !== 'tui') {
    while (current()) {
      const rows = getRows(), labels = rows.map(r => r.label + ' · ' + r.value);
      const selected = await ctx.ui.select(title, labels);
      if (!current()) return;
      if (selected === undefined && ctx.mode === 'rpc') return 'leave';
      const row = rows[labels.indexOf(selected)];
      if (!row) return;
      if (await change(row.label, row.values ? next(row.values, row.value) : row.value) === 'close') return 'leave';
    }
    return;
  }
  return livePage(ctx, title, current, (_tui, theme, run, back) => {
    let rows = [], list;
    const colors = { label: (s, selected) => selected ? theme.fg('accent', s) : s, value: s => theme.fg('muted', s),
      description: s => theme.fg('dim', s), hint: s => theme.fg('dim', s), get cursor() { return theme.fg('accent', '→ '); } };
    function refresh(focus) {
      const fresh = getRows();
      if (list && fresh.length === rows.length && fresh.every((r, i) => r.label === rows[i].label)) {
        for (const row of fresh) list.updateValue(row.label, String(row.value));
      } else {
        // SettingsList has updateValue, but not setItems (Reviewer appears only in auto).
        list = new SettingsList(fresh.map(r => ({ id: r.label, label: r.label, currentValue: String(r.value),
          values: r.values ?? [String(r.value)], description: r.hint })), 8, colors, (id, value) => {
          // Don't display an optimistic value while a persistent setting is being saved.
          list.updateValue(id, String(rows.find(r => r.label === id).value));
          run(() => change(id, value), () => refresh(id));
        }, back);
        if (focus) list.selectItem(focus);
      }
      rows = fresh;
    }
    refresh();
    return { render: w => list.render(w), handleInput: k => list.handleInput(k), handleMouse: e => list.handleMouse(e), invalidate: () => list.invalidate() };
  });
}

export async function grantPage(ctx, title, getRows, exitHint, stageScope, edit, current, getSignal) {
  if (ctx.mode !== 'tui') {
    while (current()) {
      const rows = getRows(), signal = getSignal();
      const select = (heading, options) => ctx.ui.select(heading, options, { signal });
      const changed = rows.some(r => r.grant && r.scope && r.scope !== r.grant.source);
      const labels = rows.map((r, i) => `${i + 1}. ${singleLine(r.label)} · ${singleLine(r.value)}`);
      const selected = await select(changed ? title + ' · leaving this list saves scope changes' : title, labels);
      if (!current()) return;
      if (selected === undefined && ctx.mode === 'rpc') return 'leave';
      const row = rows[labels.indexOf(selected)];
      if (!row) return;
      const actions = [[row.enter, 'enter'], ...(row.command ? [['Edit command', 'command']] : []),
        ...(row.scope ? [['Choose scope…', 'scope']] : []), ...(row.grant ? [['Delete', 'remove']] : [])];
      const chosen = await select(selected, actions.map(([label]) => label));
      const action = actions.find(([label]) => chosen === label)?.[1];
      if (!current()) return;
      if (action === 'scope') {
        const scope = await select('Scope for this entry', scopes);
        if (current()) stageScope(row, scope);
      } else if (action) await edit(row, action);
    }
    return;
  }
  return livePage(ctx, title, current, (tui, theme, run, back, keys) => {
    let rows, items, list, compact, editor, focused = false, disposed = false;
    function inline(options) {
      if (disposed || !current()) return;
      return new Promise(resolve => {
        editor = commandInput(keys, theme, options, result => { editor = undefined; resolve(result); });
        editor.focused = focused;
        tui.requestRender();
      });
    }
    const accent = s => theme.fg('accent', s), muted = s => theme.fg('muted', s);
    const selected = () => Number(list.getSelectedItem().value);
    function activate(action) {
      const i = selected();
      run(() => edit(rows[i], action, inline), () => refresh(i));
    }
    function updateLabel(i) {
      items[i].label = singleLine(rows[i].label) + (compact ? ' ' + items[i].description : '');
    }
    function refresh(index) {
      rows = getRows(); compact = false;
      items = rows.map((r, i) => ({ value: String(i), label: singleLine(r.label), description: singleLine(r.value) }));
      list = new SelectList(items, Math.max(1, Math.min(10, tui.terminal.rows - 6)), {
        selectedPrefix: accent, selectedText: accent, description: muted, scrollInfo: muted, noMatch: muted,
      }, { minPrimaryColumnWidth: 9, maxPrimaryColumnWidth: 28 });
      list.setSelectedIndex(Math.min(index, rows.length - 1));
      list.onSelect = () => activate('enter');
      list.onCancel = back;
    }
    refresh(0);
    return {
      get editing() { return Boolean(editor); },
      set focused(value) { focused = value; if (editor) editor.focused = value; },
      dispose() { disposed = true; editor?.cancel(); },
      invalidate: () => list.invalidate(), handleMouse: e => list.handleMouse(e),
      render(width) {
        // On narrow screens Pi omits the description column. Retain the target and scope.
        if (compact !== (width <= 40)) { compact = width <= 40; items.forEach((_, i) => updateLabel(i)); }
        const lines = list.render(width);
        if (!editor) return lines;
        const fields = editor.render(width, Math.max(2, tui.terminal.rows - 7));
        const room = Math.max(1, tui.terminal.rows - fields.length - 6);
        const start = Math.max(0, lines.findIndex(line => line.includes('→ ')) - room + 1);
        return [...lines.slice(start, start + room), ...fields];
      },
      handleInput(data) {
        if (editor) return editor.handleInput(data);
        const i = selected(), row = rows[i];
        if (matchesKey(data, 'space') && row.scope) {
          stageScope(row, next(scopes, row.scope));
          items[i].description = singleLine(row.value); updateLabel(i);
          return;
        }
        if (matchesKey(data, 'tab') && row.command) return activate('command');
        if ((matchesKey(data, 'backspace') || matchesKey(data, 'delete')) && row.grant) return activate('remove');
        list.handleInput(data);
      },
      hint() {
        if (editor) return editor.hint();
        const row = rows[selected()], changed = rows.some(r => r.grant && r.scope && r.scope !== r.grant.source);
        return [row.scope && 'Space scope', 'Enter ' + row.enter.toLowerCase(), row.command && 'Tab command', row.grant && 'Del remove', changed ? exitHint + ' & save scopes' : exitHint].filter(Boolean).join(' · ');
      },
    };
  });
}
