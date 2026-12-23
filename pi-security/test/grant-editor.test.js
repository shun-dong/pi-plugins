import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getPackageDir } from '@earendil-works/pi-coding-agent';
import { getKeybindings, visibleWidth } from '@earendil-works/pi-tui';
import { settings } from '../src/config.js';
import { Gateway } from '../src/gateway.js';
import { commandGrant, resourceGrant } from '../src/grant-editor.js';
import { commandRule, editCommand, matchesCommand } from '../src/matching.js';
import { grantPage, settingsPage } from '../src/panel.js';
import { moveGrants, parseResource, resourceRule } from '../src/rules.js';
import { registerMenus } from '../src/menus.js';

function fixture(t, config = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-grant-edit-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { defaultMode: 'manual' }, ...config }));
  const file = join(cwd, 'input'); writeFileSync(file, 'private fixture');
  return { gate, cwd, runtime: { agentDir: cwd }, file };
}

test('scope batches check stale sources and collisions before moving any row, and allow vacated destinations', t => {
  const { gate } = fixture(t), a = resourceRule(parseResource('net:a.invalid')), b = resourceRule(parseResource('net:b.invalid'));
  const { Session, Project, Global } = gate.stores();
  Session.save(a); Project.save(b); Global.save(b);
  const moves = [{ from: Session, previous: a, to: Project, next: a }, { from: Project, previous: b, to: Global, next: b }];
  assert.throws(() => moveGrants(moves), /already exists/);
  assert.deepEqual(Session.list(), [a]); assert.deepEqual(Project.list(), [b]); assert.deepEqual(Global.list(), [b]);
  Project.change(b); assert.throws(() => moveGrants(moves), /changed/);
  assert.deepEqual(Session.list(), [a]); assert.deepEqual(Project.list(), []);
  Project.save(b); moves.push({ from: Global, previous: b, to: Session, next: b });
  moveGrants(moves); assert.deepEqual(Session.list(), [b]); assert.deepEqual(Project.list(), [a]); assert.deepEqual(Global.list(), [b]);
});

test('a destination write failure restores the pre-exit scopes', t => {
  const { gate } = fixture(t), a = resourceRule(parseResource('net:a.invalid')), b = resourceRule(parseResource('net:b.invalid'));
  gate.session.save(a); gate.rules.save(b);
  const commit = gate.global.commit.bind(gate.global);
  t.mock.method(gate.global, 'commit', rows => { if (rows.has(b.key)) throw new Error('Disk full'); commit(rows); });
  assert.throws(() => moveGrants([{ from: gate.session, previous: a, to: gate.rules, next: a },
    { from: gate.rules, previous: b, to: gate.global, next: b }]), /Disk full/);
  assert.deepEqual(gate.session.list(), [a]); assert.deepEqual(gate.rules.list(), [b]); assert.deepEqual(gate.global.list(), []);
});

test('grant help labels each step in either order; examples never become input', async t => {
  const { cwd, gate, file, runtime } = fixture(t), access = '@file:' + file, command = `cat -n ${file}`;
  const calls = [], answers = [];
  const ctx = { cwd, ui: { editor(title, prefill) { calls.push({ title, prefill }); return answers.shift(); } } };
  let saved;
  for (const field of ['enter', 'command']) {
    const accessFirst = field === 'enter';
    answers.push(...(accessFirst ? [access, command] : [command, access]));
    saved = await commandGrant(ctx, gate, runtime, 'Project', field);
    const [first, second] = calls.splice(0);
    assert.match(first.title.split('\n')[0], /\[Project\] \(1\/2\)$/);
    assert.match(second.title.split('\n')[0], /\[Project\] \(2\/2\)$/);
    assert.deepEqual([first.prefill, second.prefill], ['', '']);
    const [resources, program] = accessFirst ? [first.title, second.title] : [second.title, first.title];
    assert.match(resources, /Read only +@file:.*\n +Read & write +file:.*\n +Connect +net:/);
    assert.match(resources, /host alone:.*no sandbox.*your user/);
    assert.match(program, /One command: cat -n .*\nWhole-line regex: \/git commit -m/);
    assert.ok(second.title.includes(accessFirst ? 'Access: ' + access : 'Command: cat -n ' + file));
    assert.equal(saved.match.command, command);
  }
  // Editing one half is not a two-step flow. Only the saved values are prefilled.
  for (const [field, expected] of [['enter', access], ['command', command]]) {
    await commandGrant(ctx, gate, runtime, 'Global', field, saved);
    const { title, prefill } = calls.shift(); assert.match(title.split('\n')[0], /\[Global\]$/); assert.equal(prefill, expected);
  }
  answers.push('host'); await commandGrant(ctx, gate, runtime, 'Session', 'enter');
  const [, hostCommand] = calls.splice(0);
  assert.match(hostCommand.title, /Access: host \(no sandbox; full access as your user\)/);
  await resourceGrant(ctx, gate, 'Session');
  const ambient = calls.shift(); assert.match(ambient.title, /one resource for ordinary tools/i); assert.doesNotMatch(ambient.title, /host alone/);
  assert.equal(ambient.prefill, ''); assert.deepEqual(gate.session.list(), []);
});

test('manual creation never runs a program, never guesses a resource set and rechecks mixed file types before saving', async t => {
  const { cwd, runtime, gate, file } = fixture(t);
  const marker = join(cwd, 'ran'), executable = join(cwd, 'example');
  writeFileSync(executable, '#!/bin/sh\ntouch ' + marker, { mode: 0o700 });
  const draft = async (field, ...answers) => commandGrant({ cwd, ui: { editor: () => {
    const answer = answers.shift(); return typeof answer === 'function' ? answer() : answer;
  } } }, gate, runtime, 'Project', field);
  assert.equal(await draft('command', './example', undefined), undefined);
  assert.equal(await draft('enter', `@file:${file}`, undefined), undefined);
  assert.equal((await draft('enter', `@file:${file}`, './example')).match.binding.invocation, './example');
  await assert.rejects(draft('command', '/sh -c .*/', `@file:${file}`), /literal/);
  await assert.rejects(draft('enter', 'host\nnet:two.invalid', './example'), /host access alone/);
  await assert.rejects(draft('enter', `@file:${file}\nnet:one.invalid`, () => { rmSync(file); mkdirSync(file); return './example'; }), /Resource changed/);
  assert.throws(() => readFileSync(marker), /ENOENT/); assert.deepEqual(gate.rules.list(), []);
});

test('snapshots persist only the displayed command, never per-argument matchers or a regex sample', t => {
  const { cwd, gate, file } = fixture(t);
  const request = argv => commandRule({ tool: 'exec', args: { program: 'cat', argv },
    executable: { path: '/usr/bin/cat', stamp: 'fixture' }, cwd }, ['@file:' + file]);
  const exact = request(['a b', '', '/literal/']);
  const regex = editCommand(request(['private sample']), '/cat "[^"]*"/', true);
  gate.rules.saveAll([exact, regex]);
  const text = readFileSync(join(gate.rules.dir, 'rules.json'), 'utf8');
  assert.doesNotMatch(text, /private sample|"arguments"|"context"|"commandRegex"/);
  assert.deepEqual(JSON.parse(text).map(r => r.match.command), ['cat "a b" "" "/literal/"', '/cat "[^"]*"/']);
  const [first, second] = gate.rules.list();
  assert.deepEqual([first, second], [exact, regex]);
  assert.ok(matchesCommand(first.match, exact.match));
  assert.ok(!matchesCommand(first.match, request(['a', 'b', '', '/literal/']).match));
  assert.ok(matchesCommand(second.match, request(['new value']).match));
  assert.ok(!matchesCommand(second.match, request(['new', 'value']).match));
});

test('unsupported matcher records neither appear as editable commands nor authorize requests', async t => {
  const { cwd, gate, file } = fixture(t);
  const delta = parseResource('@file:' + file);
  const action = { tool: 'exec', args: { program: 'cat', argv: [file] }, executable: { path: '/usr/bin/cat', stamp: 'fixture' }, cwd };
  const { command, ...fixed } = commandRule(action, ['@file:' + file]).match;
  mkdirSync(gate.rules.dir, { recursive: true });
  writeFileSync(join(gate.rules.dir, 'rules.json'), JSON.stringify([
    { match: { ...fixed, arguments: [{ exact: file }] } }, { match: { ...fixed, arguments: [{ regex: '.*' }] } },
    { match: { ...fixed, binding: undefined, context: 'opaque', command } }, { label: 'old shell command' },
  ]));
  assert.deepEqual(gate.rules.list(), []);
  await assert.rejects(gate.authorize({ hasUI: false }, action, [delta], 'fixture'), /User approval required/);
});

test('configurable approval deny rejects even configured requests before review', async t => {
  const { gate, file } = fixture(t, { permission: { defaultMode: 'deny', allow: [parseResource('net:demo.example:443')] } });
  assert.equal(gate.approval, 'deny');
  await assert.rejects(gate.authorize({ hasUI: false }, { tool: 'read', args: { path: file } }, parseResource('net:demo.example'), 'test'), /disabled/);
});

test('both layouts use borders and aligned values; compact grant rows still identify their target after resizing', async () => {
  let view;
  const ctx = { mode: 'tui', ui: { custom: factory => { const result = Promise.withResolvers();
    view = factory({ terminal: { rows: 20 }, requestRender() {} }, { fg: (_token, s) => s, bold: s => s }, getKeybindings(), result.resolve);
    return result.promise;
  } } };
  const rows = [{ label: 'Approval', value: 'manual', values: ['auto', 'manual', 'deny'] }, { label: 'Grants', value: 4 }];
  const choice = settingsPage(ctx, 'Permissions', () => rows, (id, value) => { assert.equal(id, 'Approval'); rows[0].value = value; }, () => true);
  const frame = view.render(65);
  assert.match(frame[0], /^─{65}$/); assert.equal(frame[0], frame.at(-1));
  assert.equal(frame.find(s => s.includes('Approval')).indexOf('manual'), frame.find(s => s.includes('Grants')).indexOf('4'));
  view.handleInput('\r'); assert.ok(view.render(65).some(s => /^→ Approval\s+deny$/.test(s)));
  view.handleInput('\x1b'); await choice;
  const row = { id: 'test', label: '[Session]', value: 'net:fixture.test:443', enter: 'Edit resource', scope: 'Session' };
  const edits = [];
  const close = grantPage(ctx, 'Extension', () => [row], 'Esc close', (_, scope) => { row.label = '[' + scope + ']'; row.scope = scope; },
    (_, action) => { edits.push(action); }, () => true);
  for (const width of [30, 92, 35]) {
    const lines = view.render(width); assert.ok(lines.every(s => visibleWidth(s) <= width));
    assert.ok(lines.some(s => s.includes('fixture.test')));
  }
  view.handleInput(' '); view.handleInput(' '); assert.equal(row.scope, 'Global');
  assert.ok(view.render(80).some(s => s.includes('[Global]')));
  view.handleInput('\r'); assert.deepEqual(edits, ['enter']); view.handleInput('\x1b'); assert.equal(await close, 'leave');
});

test('a pending settings save never displays an uncommitted reviewer or reopens the menu', async () => {
  const saved = Promise.withResolvers(), done = Promise.withResolvers();
  let view, reviewer = 'Codex', writes = 0, mounts = 0;
  const ctx = { mode: 'tui', ui: { custom: factory => {
    mounts++;
    view = factory({ terminal: { rows: 20 }, requestRender() {} }, { fg: (_, s) => s, bold: s => s }, getKeybindings(), done.resolve);
    return done.promise;
  } } };
  const page = settingsPage(ctx, 'Permissions', () => [{ label: 'Reviewer', value: reviewer, values: ['Codex', 'Jev'] }],
    async (_, value) => { writes++; await saved.promise; reviewer = value; }, () => true);
  view.handleInput('\r'); view.handleInput('\r');
  assert.equal(writes, 1); assert.match(view.render(60).join('\n'), /→ Reviewer\s+Codex/);
  saved.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.match(view.render(60).join('\n'), /→ Reviewer\s+Jev/);
  view.handleInput('\x1b'); await page; assert.equal(mounts, 1);
});

test('RPC grants save the selected scope on list dismissal, not on dismissal of an inner editor', async t => {
  const { gate, runtime, file, cwd } = fixture(t), cmds = {}, notices = [];
  gate.onUpdate = text => notices.push(text);
  registerMenus({ registerCommand: (name, { handler }) => { cmds[name] = handler; }, registerShortcut() {} }, { gateway: () => gate, runtime });
  const picks = [/Add command grant/, 'Choose scope…', 'Global', /Add command grant.*Global/, 'Edit command', undefined];
  const edits = ['cat ' + file, '@file:' + file];
  const ctx = { mode: 'rpc', cwd, ui: { select: (_, opts) => {
    assert.ok(picks.length, 'unexpected dialog');
    const p = picks.shift(); if (p === undefined) return;
    if (typeof p === 'function') return p();
    const result = opts.find(s => p instanceof RegExp ? p.test(s) : s === p); assert.ok(result, String(p)); return result;
  }, editor: () => edits.shift(), notify: msg => assert.fail(msg) } };
  await cmds.permissions('grants', ctx); assert.equal(gate.global.list()[0].match.workspace, null); assert.deepEqual(gate.session.list(), []);
  const original = gate.global.list()[0];
  assert.equal(notices.length, 1); assert.match(notices[0], /Added command grant for matching explicit requests only \[Global\]/);
  picks.push(/\[Global\]/, 'Choose scope…', 'Session', /Global → Session/, 'Edit resources', () => {
    assert.deepEqual(gate.global.list(), [original]); assert.deepEqual(gate.session.list(), []);
    assert.equal(notices.length, 1, 'Staging or cancelling an editor must not announce a move');
    return undefined; // Leave the actual list, not the inner editor.
  });
  edits.push(undefined); await cmds.permissions('grants', ctx);
  assert.deepEqual(gate.global.list(), []);
  assert.deepEqual(gate.session.list()[0].match, { ...original.match, workspace: cwd });
  assert.deepEqual(picks, []); assert.deepEqual(edits, []);
  assert.equal(notices.length, 2); assert.match(notices[1], /Moved command grant.*Global → Session/);
});

// Drive the real selection component. A user Back and a missing/destroyed UI
// result are distinct even though neither selects a grant row.
function extensionList(f, ...steps) {
  const cmds = {}, errors = [];
  registerMenus({ registerCommand: (name, { handler }) => { cmds[name] = handler; }, registerShortcut() {} },
    { gateway: () => f.gate, runtime: f.runtime });
  const ui = { editor: () => assert.fail('A scope-only move must not open an editor'), notify: msg => errors.push(msg),
    custom: factory => new Promise(resolve => {
      const view = factory({ terminal: { rows: 20 }, requestRender() {} }, { fg: (_, s) => s, bold: s => s }, getKeybindings(), resolve);
      assert.ok(steps.length, 'unexpected menu'); steps.shift()(view, resolve);
    }) };
  return cmds.sandbox('extension', { cwd: f.cwd, mode: 'tui', ui }).then(() => { assert.deepEqual(steps, []); return errors; });
}

test('Space on several saved rows writes only their final destinations on Esc; Add alone creates nothing', async t => {
  const f = fixture(t), { Session, Project, Global } = f.gate.stores();
  const a = resourceRule(parseResource('@file:' + f.file)), b = resourceRule(parseResource('net:other.invalid'));
  Session.save(a); Project.save(b);
  const notices = []; f.gate.onUpdate = text => notices.push(text);
  const active = f.gate.controller.signal;
  assert.deepEqual(await extensionList(f, view => {
    const key = data => view.handleInput(data);
    key(' '); key(' '); key('\x1b[B'); key(' '); key(' '); key('\x1b[B'); key(' ');
    const frame = view.render(100).join('\n');
    assert.match(frame, /Session → Global/); assert.match(frame, /Project → Session/); assert.match(frame, /Esc close & save scopes/);
    assert.deepEqual(Session.list(), [a]); assert.deepEqual(Project.list(), [b]); assert.deepEqual(Global.list(), []);
    assert.equal(active.aborted, false); assert.deepEqual(notices, []); key('\x1b');
  }), []);
  assert.deepEqual(Session.list(), [b]); assert.deepEqual(Project.list(), []); assert.deepEqual(Global.list(), [a]); assert.ok(active.aborted);
  assert.equal(notices.length, 1); assert.match(notices[0], /Session → Global.*Project → Session/);
});

test('cycling back, UI teardown and an invalidated menu do not move or recreate a grant', async t => {
  const f = fixture(t), res = resourceRule(parseResource('@file:' + f.file)); f.gate.session.save(res);
  const notices = []; f.gate.onUpdate = text => notices.push(text);
  const active = f.gate.elevated.signal;
  await extensionList(f, view => { for (const data of [' ', ' ', ' ', '\x1b']) view.handleInput(data); });
  await extensionList(f, (view, teardown) => { view.handleInput(' '); teardown(undefined); });
  assert.equal(active.aborted, false);
  await extensionList(f, view => { view.handleInput(' '); f.gate.invalidate(); view.handleInput('\x1b'); });
  assert.deepEqual(f.gate.session.list(), [res]); assert.deepEqual(f.gate.rules.list(), []);
  assert.deepEqual(notices, []);
  await extensionList(f, view => { view.handleInput(' '); view.handleInput('\x7f'); view.handleInput('\x1b'); });
  assert.deepEqual(f.gate.session.list(), []); assert.deepEqual(f.gate.rules.list(), []);
  assert.equal(notices.length, 1); assert.match(notices[0], /Removed sandbox grant.*\[Session\]/);
});

test('list exit rejects the entire scope batch if a staged file has changed type', async t => {
  const f = fixture(t), a = resourceRule(parseResource('net:still-valid.invalid')), b = resourceRule(parseResource('file:' + f.file));
  f.gate.session.saveAll([a, b]); f.gate.onUpdate = t.mock.fn();
  const errors = await extensionList(f, view => {
    for (const data of [' ', '\x1b[B', ' ']) view.handleInput(data);
    rmSync(f.file); mkdirSync(f.file); view.handleInput('\x1b');
  });
  assert.equal(errors.length, 1); assert.match(errors[0], /Could not save scope changes: Resource changed/);
  assert.equal(f.gate.onUpdate.mock.callCount(), 0);
  assert.deepEqual(f.gate.rules.list(), []); assert.deepEqual(f.gate.session.list(), [a, b]);
});

function permissionsPage(t, f) {
  let view, quit, current = f.gate, handler;
  const updates = [], errors = [], status = t.mock.fn(), editor = t.mock.fn();
  const ui = { notify: message => errors.push(message), editor, custom: factory => new Promise(resolve => {
    quit = resolve;
    view = factory({ terminal: { rows: 18 }, requestRender() {} }, { fg: (_, s) => s, bold: s => s }, getKeybindings(), resolve);
  }) };
  f.gate.onUpdate = text => updates.push(text);
  registerMenus({ registerCommand: (id, cmd) => { if (id === 'permissions') handler = cmd.handler; }, registerShortcut() {} },
    { gateway: () => current, runtime: f.runtime, status });
  return { open: (arg = '') => handler(arg, { mode: 'tui', cwd: f.cwd, ui }), key: data => view.handleInput(data),
    render: () => view.render(85).join('\n'), teardown: () => { view.dispose(); quit(); }, invalidate: () => { current = undefined; },
    updates, errors, status, editor };
}

test('Permissions commits only the last approval and reviewer together, on explicit exit', async t => {
  const f = fixture(t, { permission: { defaultMode: 'auto' } });
  f.runtime.piDir = getPackageDir();
  const m = permissionsPage(t, f), { gate } = f, epoch = gate.elevated.signal;
  const path = join(f.cwd, 'settings.json'); writeFileSync(path, '{"unrelated":true}');
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  const page = m.open();
  m.key('\x1b[B'); m.key(' '); m.key(' '); assert.match(m.render(), /Reviewer\s+Self/);
  m.key('\x1b[A'); m.key('\r'); m.key('\r'); assert.match(m.render(), /Approval\s+deny/); assert.doesNotMatch(m.render(), /→ Reviewer/);
  assert.deepEqual(read(), { unrelated: true }); assert.equal(epoch.aborted, false);
  assert.equal(gate.approval, 'auto'); assert.equal(gate.reviewer, 'codex'); assert.equal(m.status.mock.callCount(), 0); assert.deepEqual(m.updates, []);
  m.key('\x1b'); await page;
  assert.deepEqual(m.errors, []); assert.equal(gate.approval, 'deny'); assert.equal(gate.reviewer, 'self'); assert.ok(epoch.aborted);
  assert.deepEqual(read(), { unrelated: true, 'pi-sandbox-permissions': { permission: { reviewer: 'self' } } });
  assert.equal(m.status.mock.callCount(), 1); assert.deepEqual(m.updates, ['approval: auto → deny; reviewer: codex → self.']);
});

test('Permissions discards round trips, failed reviewer writes, teardown and stale drafts without ever applying deny', async t => {
  const f = fixture(t, { permission: { defaultMode: 'auto' } }); f.runtime.piDir = getPackageDir();
  const m = permissionsPage(t, f), epoch = f.gate.elevated.signal;
  let page = m.open(); for (const k of [' ', ' ', ' ', '\x1b']) m.key(k); await page;
  page = m.open(); m.key(' '); m.teardown(); await page;
  page = m.open(); writeFileSync(join(f.cwd, 'settings.json'), '{');
  for (const k of ['\x1b[B', ' ', '\x1b[A', ' ', ' ', '\x1b']) m.key(k); await page;
  assert.equal(m.errors.length, 1); assert.match(m.errors[0], /Could not save/);
  page = m.open(); m.key(' '); m.invalidate(); m.key('\x1b'); await page;
  assert.equal(epoch.aborted, false); assert.equal(f.gate.approval, 'auto'); assert.equal(f.gate.reviewer, 'codex'); assert.deepEqual(m.updates, []);
});

test('Grants keeps the same list mounted for command input; only resources use another dialog', async t => {
  const f = fixture(t), m = permissionsPage(t, f);
  const page = m.open('grants'), tick = () => new Promise(resolve => setImmediate(resolve));
  m.editor.mock.mockImplementation(() => '@file:' + f.file);
  m.key(' '); m.key('\t');
  assert.match(m.render(), /Add command grant[\s\S]*Exact command or \/regex\//);
  m.key('/cat [/'); assert.match(m.render(), /Invalid regex/); m.key('\r');
  assert.equal(m.editor.mock.callCount(), 0); m.key('\x15'); m.key(`/cat (-n )?${f.file}/`);
  assert.match(m.render(), /Valid regex/); m.key('\r'); await tick();
  assert.equal(m.editor.mock.callCount(), 1); assert.match(m.editor.mock.calls[0].arguments[0], /Command access \[Project\] \(2\/2\)/);
  const [saved] = f.gate.rules.list(); assert.equal(saved.match.command, `/cat (-n )?${f.file}/`);
  assert.match(m.render(), /→ \[Project\]/); m.key('\t'); m.key('\x15'); m.key('cat -n'); m.key('\x1b'); await tick();
  assert.equal(m.editor.mock.callCount(), 1); assert.deepEqual(f.gate.rules.list(), [saved]);
  m.key('\t'); m.key('\x15'); m.key('cat -n'); m.key('\r'); await tick();
  assert.equal(m.editor.mock.callCount(), 1); assert.equal(f.gate.rules.list()[0].match.command, 'cat -n');
  m.key('\x1b'); await page; assert.deepEqual(m.errors, []); assert.equal(m.updates.length, 2);
});

test('an inner RPC menu exit does not commit the outer approval draft', async t => {
  const f = fixture(t, { permission: { defaultMode: 'auto' } }), gate = f.gate, notices = [];
  const epoch = gate.elevated.signal;
  let handler;
  registerMenus({ registerCommand: (name, command) => { if (name === 'permissions') handler = command.handler; }, registerShortcut() {} },
    { gateway: () => gate, status() {}, runtime: f.runtime });
  gate.onUpdate = text => notices.push(text);
  const picks = [/Approval · auto/, /Grants · 0/, undefined, /Approval · manual/, undefined];
  const titles = [];
  await handler('', { cwd: f.cwd, mode: 'rpc', ui: { select: (title, labels) => {
    titles.push(title); assert.equal(epoch.aborted, false); assert.deepEqual(notices, []); assert.equal(gate.approval, 'auto');
    const expected = picks.shift(); if (!expected) return;
    const value = labels.find(l => expected.test(l)); assert.ok(value); return value;
  } } });
  assert.deepEqual(titles, ['Permissions', 'Permissions', 'Grants', 'Permissions', 'Permissions']);
  assert.ok(epoch.aborted); assert.deepEqual(notices, ['approval: auto → deny.']);
});
