import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync, copyFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { InMemoryCredentialStore, validateToolArguments } from '@earendil-works/pi-ai';
import { getKeybindings } from '@earendil-works/pi-tui';
import { createAgentSession, DefaultResourceLoader, getPackageDir, ModelRegistry, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { permissionLabel, RuleStore } from '../src/rules.js';
import extension from '../src/extension.js';

test('pi SDK session, bubblewrap and native workers', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sandbox-integration-'));
  const agentDir = join(root, 'agent');
  const cwd = join(root, 'work');
  mkdirSync(cwd); mkdirSync(agentDir);
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (oldDir) process.env.PI_CODING_AGENT_DIR = oldDir;
    else delete process.env.PI_CODING_AGENT_DIR;
    rmSync(root, { force: true, recursive: true });
  });
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ 'pi-sandbox-permissions': { sandbox: { filesystem: { readBase: 'minimal', writableTemp: false } }, permission: { defaultMode: 'manual', allow: [{ kind: 'fs.read', path: '/example' }] } } }));
  async function open(manager, workspace = cwd) {
    const loader = new DefaultResourceLoader({ cwd: workspace, agentDir, noExtensions: true, extensionFactories: [extension] });
    await loader.reload();
    const { session } = await createAgentSession({ cwd: workspace, agentDir, resourceLoader: loader,
      settingsManager: SettingsManager.create(workspace, agentDir), sessionManager: manager });
    return session;
  }
  const sessionDir = join(agentDir, 'sessions');
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendMessage({ role: 'user', content: 'Exercise persisted permissions', timestamp: Date.now() });
  let session = await open(manager);
  t.after(() => session.dispose());
  const choices = [], edits = [], approvalOptions = [];
  let widget;
  const widgetTheme = { fg: (_, text) => text }, widgetTui = { requestRender: t.mock.fn() };
  const makeWidget = (key, content, options) => ({ key, view: content(widgetTui, widgetTheme), placement: options?.placement });
  const setStatus = t.mock.fn(), setWidget = t.mock.fn((...args) => { widget?.view.dispose(); widget = makeWidget(...args); });
  function assertPermissionLine(text, mounted = widget) {
    assert.equal(mounted.key, 'sandbox-permissions');
    assert.equal(mounted.placement, 'belowEditor');
    assert.deepEqual(mounted.view.render(80).map(line => line.trimEnd()), [text]);
  }
  const panelKeys = [], screens = [], pages = [];
  function inlineCommand(text) {
    panelKeys.push([null, '\x15'], [null, '\x1b[200~' + text + '\x1b[201~'], [null, '\r']);
  }
  function choose(labels) {
    approvalOptions.push(labels);
    assert.ok(choices.length, 'unexpected approval');
    const choice = choices.shift();
    return choice instanceof RegExp ? labels.find(label => choice.test(label)) : choice;
  }
  async function custom(factory, options) {
    const result = Promise.withResolvers();
    let done = false;
    const component = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_color, text) => text, bold: text => text }, getKeybindings(), value => { done = true; result.resolve(value); });
    if (options?.blocked?.kind === 'permission') {
      const lines = component.render(160);
      const labels = lines.slice(lines.indexOf('→ Deny'), -1).map(row => row.slice(2));
      const expected = choose(labels);
      const [label, scope] = expected.split(':');
      const index = scope ? labels.findIndex(s => s.startsWith(label + ' [')) : labels.indexOf(expected);
      assert.ok(index >= 0, 'missing approval option: ' + labels);
      for (let i = 0; i < index; i++) component.handleInput('\x1b[B');
      for (let i = 0; i < ['Session', 'Project', 'Global'].indexOf(scope); i++) component.handleInput(' ');
      component.handleInput('\r');
      return result.promise.finally(() => component.dispose());
    }
    pages.push(component);
    try {
      while (!done) {
        // Pi routes keys to the top dialog; let async edits finish between keys.
        await new Promise(resolve => setImmediate(resolve));
        if (done || pages.at(-1) !== component) continue;
        screens.push(component.render(180));
        const [row, key] = panelKeys.shift() ?? [null, '\x1b'];
        if (row) {
          for (let i = 0; i < 12; ++i) {
            const selected = component.render(180).find(line => line.startsWith('→ '));
            if (row.test(selected)) break;
            assert.notEqual(i, 11, 'Missing panel row: ' + row + '\n' + component.render(180).join('\n'));
            component.handleInput('\x1b[B');
          }
        }
        component.handleInput(key);
      }
    } finally { pages.splice(pages.indexOf(component), 1); component.dispose(); }
    return result.promise;
  }
  const ui = { ...session.extensionRunner.createContext().ui, custom, setStatus, setWidget, editor: async () => edits.shift(),
    select: async (_title, labels) => choose(labels) };
  await session.bindExtensions({ mode: 'tui', uiContext: ui });
  assertPermissionLine('file write · net whitelist · approval manual');
  assert.equal(setWidget.mock.callCount(), 1);
  assert.equal(setStatus.mock.callCount(), 0, 'Permission state must not also appear in the footer');
  async function reopen(manager) {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    session = await open(manager);
    await session.bindExtensions({ mode: 'tui', uiContext: ui });
  }
  const call = (tool, args, ctx = session.extensionRunner.createToolContext('test')) =>
    session.getToolDefinition(tool).execute('test', args, undefined, undefined, ctx);
  const elevated = { sandbox_permissions: 'require_escalated', justification: 'Integration test in a disposable directory' };
  // Compound shell fixtures explicitly request an interpreter as one program.
  // Rejections are exit statuses at the CLI; unwrap those in rejection-oriented tests.
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  async function permitScript({ command, timeout, additional_permissions = [], sandbox_permissions, justification }, ctx) {
    const resources = additional_permissions.map(permissionLabel);
    if (sandbox_permissions === 'require_escalated') resources.push('host');
    const words = ['permit', '--reason', justification, ...resources, '--', 'bash', '-c', command];
    const result = await call('bash', { command: words.map(quote).join(' '), timeout }, ctx);
    if (result.isError) throw new Error(result.content[0].text);
    return result;
  }
  assert.deepEqual(Object.keys(session.getToolDefinition('bash').parameters.properties).sort(), ['command', 'timeout']);
  await assert.rejects(call('bash', { command: 'true', ...elevated }), /use permit/i);
  await t.test('Pi validates scoped network requests alongside file permissions on the six file tools', () => {
    const net = { kind: 'net.connect', host: 'example.org', port: 443 };
    for (const [name, args] of Object.entries({ read: { path: 'x' }, write: { path: 'x', content: 'x' },
      edit: { path: 'x', edits: [{ oldText: 'x', newText: 'y' }] }, ls: {}, grep: { pattern: 'x' }, find: { pattern: 'x' } })) {
      const tool = session.getToolDefinition(name);
      const check = extra => validateToolArguments(tool, { name, arguments: { ...args, additional_permissions: extra, justification: 'test' } });
      const extra = [net, { kind: 'fs.read', path: '/data' }];
      assert.deepEqual(check(extra).additional_permissions, extra);
      assert.throws(() => check([{ ...net, port: 65536 }]), /Validation failed/);
      assert.throws(() => check([{ kind: 'net.connect', path: '/data' }]), /Validation failed/);
    }
  });
  await t.test('RPC receives the permission widget as plain text', async st => {
    const rpc = await open(SessionManager.inMemory(cwd));
    st.after(() => rpc.dispose());
    const capture = st.mock.fn();
    await rpc.bindExtensions({ mode: 'rpc', uiContext: { ...ui, setWidget: capture } });
    assert.deepEqual(capture.mock.calls.at(-1)?.arguments, ['sandbox-permissions',
      ['file write · net whitelist · approval manual'], { placement: 'belowEditor' }]);
    assert.equal(capture.mock.callCount(), 1, 'Successful startup must not show unavailable first');
    await rpc.prompt('/permissions manual'); assert.equal(capture.mock.callCount(), 1);
    await rpc.prompt('/permissions deny'); assert.equal(capture.mock.callCount(), 2);
    assert.deepEqual(capture.mock.calls.at(-1).arguments[1], ['file write · net whitelist · approval deny']);
    const settingsFile = join(agentDir, 'settings.json'), original = readFileSync(settingsFile);
    try {
      writeFileSync(settingsFile, JSON.stringify({ 'pi-sandbox-permissions': { invalid: true } }));
      await rpc.extensionRunner.emit({ type: 'session_start', reason: 'reload' });
      assert.equal(capture.mock.callCount(), 3);
      assert.deepEqual(capture.mock.calls.at(-1).arguments[1], ['security unavailable']);
      await assert.rejects(rpc.getToolDefinition('bash').execute('test', { command: 'true' }, undefined, undefined,
        rpc.extensionRunner.createToolContext('test')), /Security settings unavailable/);
    } finally { writeFileSync(settingsFile, original); }
  });
  await t.test('idle permission controls record only committed changes on their own branch', async st => {
    const branch = SessionManager.inMemory(cwd), rpc = await open(branch);
    const path = join(agentDir, 'settings.json'), original = readFileSync(path);
    st.after(() => { rpc.dispose(); writeFileSync(path, original); });
    const picks = [], drafts = [], errors = [];
    await rpc.bindExtensions({ mode: 'rpc', uiContext: { ...ui, setWidget() {}, select: async (_, labels) => {
      const pick = picks.shift(); if (pick === undefined) return;
      const value = labels.find(l => pick.test(l)); assert.ok(value, String(pick)); return value;
    }, editor: async () => drafts.shift(), notify: msg => errors.push(msg) } });
    const notes = () => branch.getBranch().filter(e => e.type === 'custom_message' && e.customType === 'pi-security:update').map(e => e.content);
    await rpc.prompt('/permissions manual'); await rpc.prompt('/sandbox allowlist'); assert.deepEqual(notes(), []);
    await rpc.prompt('/permissions auto');
    await rpc.extensionRunner.getShortcuts({}).get('alt+s').handler(rpc.extensionRunner.createContext());
    assert.deepEqual(notes().map(s => s.slice('Permission update: '.length)), ['approval: manual → auto.', 'file mode: workspace-write → read-only; approval: auto → manual.']);
    await rpc.prompt('/permissions reviewer self'); await rpc.prompt('/permissions reviewer self');
    assert.equal(notes().length, 3); assert.match(notes().at(-1), /reviewer: codex → self/);
    for (const target of ['@file:/example', 'net:changed.invalid']) {
      picks.push(/\[Config\]/, /^Edit allowance$/); drafts.push(target); await rpc.prompt('/permissions grants');
      assert.deepEqual(errors, []); assert.equal(notes().length, target === '@file:/example' ? 3 : 4);
    }
    assert.match(notes().at(-1), /Updated configured allowance for explicit requests only \[Config\].*@file:\/example.*→.*net:changed\.invalid:443/);
    picks.push(/\[Config\]/, /^Delete$/); await rpc.prompt('/permissions grants');
    assert.equal(notes().length, 5); assert.match(notes().at(-1), /Removed configured allowance.*net:changed\.invalid:443/);
    assert.deepEqual(errors, []);
    writeFileSync(path, '{'); await rpc.prompt('/permissions reviewer jev');
    assert.equal(notes().length, 5); assert.match(errors[0], /Could not save the default reviewer/);
    assert.ok(!manager.getBranch().some(e => e.customType === 'pi-security:update'), 'No notice in the other open session');
  });
  await t.test('the minimal read base includes a home workspace and supports scoped reads outside it', async () => {
    await session.prompt('/sandbox read-only');
    const home = realpathSync(homedir());
    const ctx = { ...session.extensionRunner.createToolContext('test'), cwd: home };
    const doc = realpathSync(join(getPackageDir(), 'docs/mcp.md'));
    const readOnce = async path => {
      choices.push('Allow once');
      return call('read', { path, additional_permissions: [{ kind: 'fs.read', path }], justification: 'Read this file' }, ctx);
    };
    assert.match((await call('read', { path: doc }, ctx)).content[0].text, /# MCP Servers/);
    assert.match((await readOnce(doc)).content[0].text, /# MCP Servers/);
    const fixture = join(root, 'home-cwd-grant');
    writeFileSync(fixture, 'one scoped file');
    assert.equal((await readOnce(fixture)).content[0].text, 'one scoped file');
    await assert.rejects(call('read', { path: fixture }, ctx), /ENOENT/);
    const probe = await call('bash', { command: 'pwd -P && test ! -w .' }, ctx);
    assert.ok(!probe.isError, probe.content[0].text);
    assert.equal(probe.content[0].text.trim(), home);
    await session.prompt('/sandbox workspace-write');
  });
  await t.test('the opened workspace includes agent data and ordinary hidden files', async () => {
    // The disposable workspace contains the Pi agent directory, just as a
    // home workspace can. Exercise the same mount policy without host fixtures.
    const ctx = { ...session.extensionRunner.createToolContext('test'), cwd: root };
    const file = join(root, 'test.txt');
    writeFileSync(file, 'visible');
    await assert.rejects(call('read', { path: file }), /ENOENT/); // Outside the usual work/ cwd.
    symlinkSync('agent/settings.json', join(root, 'hidden-link'));
    const protectedFile = join(agentDir, 'settings.json');
    const prompts = approvalOptions.length;
    for (const mode of ['workspace-write', 'read-only']) {
      await session.prompt('/sandbox ' + mode);
      assert.equal((await call('read', { path: file }, ctx)).content[0].text, 'visible');
      assert.equal((await call('read', { path: 'test.txt' }, ctx)).content[0].text, 'visible');
      assert.equal((await call('bash', { command: 'cat test.txt' }, ctx)).content[0].text, 'visible');
      assert.match((await call('ls', { path: '.' }, ctx)).content[0].text, /test\.txt/);
      assert.equal((await call('read', { path: protectedFile }, ctx)).content[0].text, readFileSync(protectedFile, 'utf8'));
      assert.equal((await call('read', { path: 'hidden-link' }, ctx)).content[0].text, readFileSync(protectedFile, 'utf8'));
      if (mode === 'workspace-write') {
        await call('write', { path: file, content: 'edited' }, ctx);
        assert.equal(readFileSync(file, 'utf8'), 'edited');
        await call('write', { path: file, content: 'visible' }, ctx);
        await call('write', { path: 'work/new-file', content: 'new' }, ctx);
        assert.equal(readFileSync(join(cwd, 'new-file'), 'utf8'), 'new');
      } else {
        assert.ok((await call('bash', { command: 'echo overwrite > test.txt' }, ctx)).isError);
        assert.equal(readFileSync(file, 'utf8'), 'visible');
      }
    }
    assert.equal(approvalOptions.length, prompts);
    await session.prompt('/sandbox workspace-write');
  });
  await t.test('default Codex read base, workspace metadata overrides and shared temp', async st => {
    const settingsFile = join(agentDir, 'settings.json');
    const original = readFileSync(settingsFile, 'utf8');
    const config = JSON.parse(original);
    delete config['pi-sandbox-permissions'].sandbox;
    const reload = () => session.extensionRunner.emit({ type: 'session_start', reason: 'reload' });
    st.after(async () => { writeFileSync(settingsFile, original); await reload(); });
    writeFileSync(settingsFile, JSON.stringify(config));
    await reload();
    const metadata = join(cwd, '.codex');
    mkdirSync(metadata);
    const file = join(metadata, 'fixture');
    writeFileSync(file, 'meta');
    st.after(() => rmSync(metadata, { recursive: true, force: true }));
    assert.equal((await call('read', { path: file })).content[0].text, 'meta');
    await assert.rejects(call('write', { path: file, content: 'blocked' }), /read.only/i);
    choices.push('Allow once');
    await call('write', { path: file, content: 'changed', justification: 'Update fixture',
      additional_permissions: [{ kind: 'fs.write', path: file }] });
    await session.prompt('/sandbox read-only');
    assert.equal((await call('read', { path: settingsFile })).content[0].text, readFileSync(settingsFile, 'utf8'));
    await session.prompt('/sandbox workspace-write');
    await call('write', { path: join(root, 'shared-temp'), content: 'shared' });
    assert.equal((await call('read', { path: join(root, 'shared-temp') })).content[0].text, 'shared');
    const gitdir = join(cwd, 'worktree-state');
    const common = join(cwd, 'common-state');
    mkdirSync(gitdir);
    mkdirSync(common);
    const pointer = join(cwd, '.git');
    writeFileSync(pointer, 'gitdir: worktree-state\n');
    writeFileSync(join(gitdir, 'commondir'), '../common-state\n');
    st.after(() => rmSync(pointer, { force: true }));
    for (const dir of [gitdir, common]) {
      const path = join(dir, 'config');
      writeFileSync(path, 'fixture');
      await assert.rejects(call('write', { path, content: 'changed' }), /read.only/i);
    }
  });
  await t.test('grant an agent sessions directory while enforcing nested denies in bwrap', async st => {
    const sessions = join(agentDir, 'sessions', '--home-fixture--');
    mkdirSync(sessions, { recursive: true });
    const hidden = join(sessions, 'private'), locked = join(sessions, 'locked');
    mkdirSync(hidden); mkdirSync(locked);
    writeFileSync(join(hidden, 'header'), 'hidden');
    writeFileSync(join(locked, 'header'), 'readable');
    const sealedFile = join(sessions, 'sealed.jsonl');
    writeFileSync(sealedFile, 'hidden');
    const settingsFile = join(agentDir, 'settings.json');
    const original = readFileSync(settingsFile, 'utf8');
    const config = JSON.parse(original);
    config['pi-sandbox-permissions'].permission.deny = [
      { kind: 'fs.read', path: hidden }, { kind: 'fs.read', path: sealedFile },
      { kind: 'fs.write', path: locked }, { kind: 'fs.read', path: join(sessions, 'future', 'private') },
    ];
    const reload = () => session.extensionRunner.emit({ type: 'session_start', reason: 'reload' });
    st.after(async () => { writeFileSync(settingsFile, original); await reload(); });
    writeFileSync(settingsFile, JSON.stringify(config));
    await reload();
    choices.push('Allow once');
    const result = await permitScript({ command: [
      'cd ../agent/sessions/--home-fixture--', 'echo allowed > output', 'cat locked/header',
      '! touch locked/added', '! cat private/header', '! cat sealed.jsonl', '! touch future/private/new',
      'echo public > future/public',
    ].join(' && '), additional_permissions: [{ kind: 'fs.write', path: sessions }], justification: 'Update session fixture' });
    assert.ok(!result.isError, result.content[0].text);
    assert.match(result.content[0].text, /readable/);
    assert.equal(readFileSync(join(sessions, 'output'), 'utf8'), 'allowed\n');
    assert.equal(existsSync(join(sessions, 'future', 'private')), false);
    assert.equal(readFileSync(join(sessions, 'future', 'public'), 'utf8'), 'public\n');
    const nestedCtx = { ...session.extensionRunner.createToolContext('test'), cwd: sessions };
    await assert.rejects(call('read', { path: join(hidden, 'header') }, nestedCtx), /EACCES|ENOENT|permission denied/i);
  });
  await t.test('denial and missing justification have no side effect', async () => {
    choices.push('Deny');
    await assert.rejects(permitScript({ ...elevated, command: 'touch denied' }), /denied/i);
    assert.equal(existsSync(join(cwd, 'denied')), false);
    await assert.rejects(call('write', { path: 'missing', content: 'x', sandbox_permissions: 'require_escalated' }), /justification/);
    assert.equal(existsSync(join(cwd, 'missing')), false);
  });
  await t.test('a read-only sibling does not prevent access to the workspace', async st => {
    const dir = join(root, 'reference');
    mkdirSync(dir);
    writeFileSync(join(dir, 'note'), 'reference text');
    chmodSync(dir, 0o555);
    st.after(() => chmodSync(dir, 0o755));
    const ctx = { ...session.extensionRunner.createToolContext('test'), cwd: root };
    assert.equal((await call('read', { path: 'reference/note' }, ctx)).content[0].text, 'reference text');
    await call('write', { path: 'work/available', content: 'ok' }, ctx);
    assert.equal(readFileSync(join(cwd, 'available'), 'utf8'), 'ok');
  });
  await t.test('a linked metadata entry leaves ordinary project files usable', async st => {
    const dir = join(root, 'linked-project');
    mkdirSync(dir);
    st.after(() => rmSync(dir, { recursive: true, force: true }));
    symlinkSync('missing-metadata', join(dir, '.agents'));
    writeFileSync(join(dir, 'note'), 'old');
    const ctx = { ...session.extensionRunner.createToolContext('test'), cwd: dir };
    await call('write', { path: 'note', content: 'new' }, ctx);
    assert.equal(readFileSync(join(dir, 'note'), 'utf8'), 'new');
    const probe = await call('bash', { command: 'test -L .agents && test ! -w .agents && test -w .' }, ctx);
    assert.ok(!probe.isError, probe.content[0].text);
  });
  await t.test('extra permission on a writable workspace file preserves atomic saves', async () => {
    const path = join(cwd, 'atomic-save');
    writeFileSync(path, 'old');
    for (const kind of ['fs.read', 'fs.write']) {
      choices.push('Allow once');
      const result = await permitScript({ command: 'echo saved > replacement && mv replacement atomic-save',
        additional_permissions: [{ kind, path }], justification: 'Save the temporary fixture' });
      assert.ok(!result.isError, result.content[0].text);
      assert.equal(readFileSync(path, 'utf8'), 'saved\n');
    }
  });
  await t.test('a configured read-only subdirectory keeps its mode under overlapping grants', async st => {
    const settingsFile = join(agentDir, 'settings.json');
    const original = readFileSync(settingsFile, 'utf8');
    const config = JSON.parse(original);
    const dir = join(cwd, 'inputs');
    const sibling = join(root, 'frozen');
    const path = join(dir, 'sample');
    mkdirSync(dir);
    mkdirSync(sibling);
    writeFileSync(path, 'input');
    config['pi-sandbox-permissions'].sandbox = { filesystem: { additionalReadPaths: [dir, sibling] } };
    const reload = () => session.extensionRunner.emit({ type: 'session_start', reason: 'reload' });
    st.after(async () => { writeFileSync(settingsFile, original); await reload(); });
    writeFileSync(settingsFile, JSON.stringify(config));
    await reload();
    choices.push('Allow once');
    const result = await permitScript({ command: 'cat inputs/sample && test ! -w inputs/sample',
      additional_permissions: [{ kind: 'fs.read', path }], justification: 'Read this input' });
    assert.ok(!result.isError, result.content[0].text);
    assert.equal(result.content[0].text, 'input');
    choices.push('Allow once');
    await call('write', { path, content: 'updated', additional_permissions: [{ kind: 'fs.write', path }], justification: 'Update this input' });
    assert.equal(readFileSync(path, 'utf8'), 'updated');
    assert.ok((await call('bash', { command: 'touch inputs/other' })).isError);
    const ctx = { ...session.extensionRunner.createToolContext('test'), cwd: root };
    const projected = await call('bash', { command: 'test -d frozen && test ! -w frozen && test -w work' }, ctx);
    assert.ok(!projected.isError, projected.content[0].text);
  });
  await t.test('default write, edit, read and shell use real processes', async () => {
    await call('write', { path: 'sample', content: 'one' });
    await call('edit', { path: 'sample', edits: [{ oldText: 'one', newText: 'two' }] });
    const result = await call('read', { path: 'sample' });
    assert.equal(result.content[0].text, 'two');
    const bash = await call('bash', { command: 'cat sample' });
    assert.match(bash.content[0].text, /two/);
    assert.equal(readFileSync(join(cwd, 'sample'), 'utf8'), 'two');
  });
  await t.test('native ls, grep and find preserve pi results', async st => {
    // Use the same locally installed fd as pi, in the disposable agent directory.
    const fd = join(oldDir || join(homedir(), '.pi', 'agent'), 'bin', 'fd');
    if (existsSync(fd)) {
      mkdirSync(join(agentDir, 'bin'), { recursive: true });
      copyFileSync(fd, join(agentDir, 'bin', 'fd'));
    }
    const rg = process.env.PATH.split(':').map(dir => join(dir, 'rg')).find(existsSync);
    if (rg) {
      mkdirSync(join(agentDir, 'bin'), { recursive: true });
      copyFileSync(rg, join(agentDir, 'bin', 'rg'));
    }
    for (const [tool, args, expected] of [
      ['ls', { path: '.' }, /sample/],
      ['grep', { path: 'sample', pattern: 'two' }, /two/],
      ['find', { path: '.', pattern: 'sample' }, /sample/],
    ]) await st.test(tool, async () => {
      const result = await call(tool, args);
      assert.match(result.content[0].text, expected);
    });
  });
  await t.test('timeout stops an approved shell before a later write', async () => {
    choices.push('Allow once');
    await assert.rejects(permitScript({ ...elevated, timeout: 0.15, command: 'sleep 1; touch late' }), /time/i);
    await new Promise(resolve => setTimeout(resolve, 1050));
    assert.equal(existsSync(join(cwd, 'late')), false);
  });
  await t.test('real restricted execution and out-of-workspace denial', async () => {
    assert.match((await call('bash', { command: 'printf sandbox-ready' })).content[0].text, /sandbox-ready/);
    writeFileSync(join(root, 'outside'), 'unseen');
    assert.equal((await call('bash', { command: 'cat ../outside' })).isError, true);
    await call('bash', { command: 'echo sandbox > ../outside' });
    assert.equal(readFileSync(join(root, 'outside'), 'utf8'), 'unseen');
    await call('write', { path: 'sandbox-file', content: 'inside' });
    assert.equal(readFileSync(join(cwd, 'sandbox-file'), 'utf8'), 'inside');
    await session.prompt('/sandbox read-only');
    const denied = await call('bash', { command: 'touch readonly-probe' });
    assert.equal(denied.isError, true);
    assert.equal(existsSync(join(cwd, 'readonly-probe')), false);
    for (const excludeFromContext of [false, true]) {
      const marker = excludeFromContext ? 'double-bang' : 'single-bang';
      const command = 'echo ' + marker + ' > ../outside';
      assert.equal(await session.extensionRunner.emitUserBash({ type: 'user_bash', command, excludeFromContext }), undefined);
      const result = await session.executeBash(command, undefined, { excludeFromContext });
      assert.equal(result.exitCode, 0);
      assert.equal(readFileSync(join(root, 'outside'), 'utf8'), marker + '\n');
      assert.equal(session.sessionManager.getBranch().at(-1).message.excludeFromContext, excludeFromContext);
    }
    await session.prompt('/sandbox workspace-write');
  });
  await t.test('scoped read exposes exactly one external file', async () => {
    const path = join(root, 'scoped');
    writeFileSync(path, 'one');
    choices.push('Allow once');
    const result = await permitScript({ command: 'cat ../scoped && test ! -e ../outside',
      additional_permissions: [{ kind: 'fs.read', path }], justification: 'Read test input' });
    assert.match(result.content[0].text, /one/);
    assert.ok(!result.isError);
    assert.equal((await call('bash', { command: 'cat ../scoped' })).isError, true);
  });
  await t.test('explicit file and directory writes in read-only mode last for the approved call', async st => {
    const path = join(root, 'scoped');
    const dir = join(root, 'shared-inputs');
    mkdirSync(dir);
    writeFileSync(join(dir, 'input'), 'input');
    const request = { additional_permissions: [{ kind: 'fs.write', path }], justification: 'Access this test file' };
    await session.prompt('/sandbox read-only');
    st.after(() => session.prompt('/sandbox workspace-write'));
    choices.push('Allow once', 'Allow once');
    await call('write', { path, content: 'updated', ...request });
    assert.equal(readFileSync(path, 'utf8'), 'updated');
    await assert.rejects(call('read', { path }), /ENOENT/);
    const result = await permitScript({ command: 'test ! -w . && cat ../shared-inputs/input && touch ../shared-inputs/new',
      additional_permissions: [{ kind: 'fs.write', path: dir }], justification: 'Access this test directory' });
    assert.ok(!result.isError, result.content[0].text);
    assert.equal(existsSync(join(dir, 'new')), true);
    await assert.rejects(call('read', { path: join(dir, 'new') }), /ENOENT/);
  });
  await t.test('one-time and remembered file approvals retain their file scope', async st => {
    const path = join(root, 'scope-check');
    const store = RuleStore.forSession(agentDir, cwd, manager);
    st.after(() => {
      for (const rule of store.list().filter(rule => rule.match?.resources.includes('@file:' + path))) store.change(rule);
    });
    writeFileSync(path, 'fixture');
    const request = { command: 'true', additional_permissions: [{ kind: 'fs.read', path }], justification: 'Check the fixture scope' };
    const ctx = session.extensionRunner.createToolContext('test');
    const changed = { ...ctx, mode: 'rpc', ui: { ...ctx.ui, select: async () => {
      rmSync(path);
      mkdirSync(path);
      return 'Allow once';
    } } };
    await assert.rejects(permitScript(request, changed), /requires a regular file/);
    rmSync(path, { recursive: true });
    writeFileSync(path, 'fixture');
    choices.push('Remember command:Session');
    assert.ok(!(await permitScript(request)).isError);
    rmSync(path);
    mkdirSync(path);
    choices.push('Deny');
    await assert.rejects(permitScript(request), /User denied/);
    choices.push('Remember command:Session');
    assert.ok(!(await permitScript(request)).isError);
    assert.ok(!(await permitScript(request)).isError);
    assert.deepEqual(choices, []);
  });
  await t.test('offline seccomp applies to descendants, including local UNIX sockets', async () => {
    const result = await call('bash', { command: 'python3 -c "import socket; socket.socket(socket.AF_UNIX)"' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Operation not permitted/);
  });
  await t.test('overlapping runs preserve existing metadata and clean temporary guards', async () => {
    mkdirSync(join(cwd, '.agents'));
    const first = call('bash', { command: 'touch ready; while test ! -f release; do sleep .02; done; ! touch .git/config', timeout: 5 });
    for (let n = 0; !existsSync(join(cwd, 'ready')) && n < 150; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(existsSync(join(cwd, 'ready')));
    const second = await call('bash', { command: 'test -d .git && ! touch .agents/config' });
    assert.ok(!second.isError);
    assert.ok(existsSync(join(cwd, '.git')));
    writeFileSync(join(cwd, 'release'), '');
    assert.ok(!(await first).isError);
    assert.equal(existsSync(join(cwd, '.git')), false);
    assert.equal(existsSync(join(cwd, '.agents')), true);
    assert.equal(existsSync(join(cwd, '.agents/config')), false);
  });
  await t.test('approval switches preserve model-facing definitions and system prompt while denying execution', async () => {
    const ctx = session.extensionRunner.createContext();
    const definitions = () => JSON.stringify(['bash', 'read', 'write', 'edit', 'find', 'grep', 'ls'].map(name => {
      const { description, parameters, promptSnippet, promptGuidelines } = session.getToolDefinition(name);
      return [name, description, parameters, promptSnippet, promptGuidelines];
    }));
    const before = definitions(), prompt = ctx.getSystemPrompt();
    for (const cmd of ['/permissions deny', '/permissions auto', '/sandbox elevation-off', '/sandbox elevation-on', '/permissions manual']) {
      await session.prompt(cmd);
      assert.equal(definitions(), before); assert.equal(ctx.getSystemPrompt(), prompt);
      if (cmd.endsWith('deny') || cmd.endsWith('-off')) {
        await assert.rejects(permitScript({ ...elevated, command: 'true' }), /disabled/);
        await assert.rejects(call('write', { ...elevated, path: 'no-elevation', content: 'no' }), /disabled/);
        assert.ok(!(await call('bash', { command: 'true' })).isError);
      }
    }
  });
  await t.test('flat toggles and Alt+S preserve independent settings and never reenable deny implicitly', async () => {
    const mounted = setWidget.mock.callCount();
    panelKeys.push([/Network\s+whitelist/, '\r'], [/Network\s+blacklist/, '\r']);
    await session.prompt('/sandbox');
    const shortcut = session.extensionRunner.getShortcuts({}).get('alt+s');
    const ctx = session.extensionRunner.createContext();
    for (const profile of ['workspace-write', 'read-only']) {
      for (const reviewer of ['auto', 'manual']) {
        await session.prompt('/sandbox ' + profile); await session.prompt('/permissions ' + reviewer);
        await shortcut.handler(ctx);
        const writing = profile === 'read-only' && reviewer === 'manual';
        assertPermissionLine(writing ? 'file write · net off · approval auto' : 'file read · net off · approval manual');
      }
    }
    const updates = () => manager.getBranch().filter(e => e.customType === 'pi-security:update').map(e => e.content);
    const start = updates().length;
    panelKeys.push([/Approval\s+auto/, '\r'], [/Approval\s+manual/, '\r']);
    await session.prompt('/permissions');
    assertPermissionLine('file write · net off · approval deny');
    assert.deepEqual(updates().slice(start), ['Permission update: approval: auto → deny.']);
    await shortcut.handler(ctx); assertPermissionLine('file read · net off · approval deny');
    const plain = widgetTheme.fg;
    try {
      widgetTheme.fg = (token, text) => `<${token}>${text}</${token}>`;
      widget.view.invalidate();
      assertPermissionLine('<warning>file read</warning> · net off · <error>approval deny</error>');
      await session.prompt('/permissions manual');
      await session.prompt('/sandbox workspace-write');
      assertPermissionLine('file write · net off · <warning>approval manual</warning>');
    } finally { widgetTheme.fg = plain; widget.view.invalidate(); }
    assert.equal(setWidget.mock.callCount(), mounted, 'Toggles must not re-register the widget');
    await session.prompt('/sandbox blacklist');
    assertPermissionLine('file write · net blacklist · approval manual');
    await session.prompt('/sandbox allowlist');
    assertPermissionLine('file write · net whitelist · approval manual');
  });
  await t.test('Grants opens a separate list and Esc restores focus on the Permissions page', async () => {
    screens.length = 0;
    panelKeys.push([/Grants\s+\d+$/, '\r'], [null, '\x1b']);
    await session.prompt('/permissions');
    assert.deepEqual(screens.map(lines => lines[1]), ['Permissions', 'Grants', 'Permissions']);
    assert.ok(!screens[0].some(line => line.includes('[Config]')));
    assert.ok(screens[1].some(line => line.includes('[Config]')));
    assert.match(screens[1].at(-2), /Esc back/);
    assert.ok(screens[2].some(s => /^→ Grants\s+\d+$/.test(s)));
  });
  await t.test('reviewer selections become the default in a new workspace', async st => {
    const settingsFile = join(agentDir, 'settings.json');
    const original = readFileSync(settingsFile, 'utf8');
    st.after(async () => {
      await session.prompt('/permissions manual');
      writeFileSync(settingsFile, original);
    });
    const readSettings = () => JSON.parse(readFileSync(settingsFile, 'utf8'));
    const workspace = join(root, 'other-project');
    mkdirSync(workspace);
    await session.prompt('/permissions auto');
    panelKeys.push([/Reviewer\s+Codex/, '\r'], [/Reviewer\s+Jev/, '\r']);
    await session.prompt('/permissions');
    const expected = JSON.parse(original);
    expected['pi-sandbox-permissions'].permission.reviewer = 'self';
    assert.deepEqual(readSettings(), expected);
    const fresh = await open(SessionManager.create(workspace, sessionDir), workspace);
    st.after(() => fresh.dispose());
    let freshWidget;
    await fresh.bindExtensions({ mode: 'tui', uiContext: { ...ui, setWidget: (...args) => { freshWidget = makeWidget(...args); } } });
    assertPermissionLine('file write · net whitelist · approval manual', freshWidget);
    await fresh.prompt('/permissions auto');
    await fresh.prompt('/permissions');
    assert.ok(screens.at(-1).some(line => /Reviewer\s+Self/.test(line)));
    await fresh.prompt('/permissions reviewer codex');
    expected['pi-sandbox-permissions'].permission.reviewer = 'codex';
    assert.deepEqual(readSettings(), expected);
    await session.prompt('/permissions');
    assert.ok(screens.at(-1).some(line => /Reviewer\s+Self/.test(line)));
    await session.prompt('/permissions reviewer codex');
  });
  await t.test('switch reviewer in Pi and approve a sandboxed write through the System One API', async st => {
    const requests = [];
    let risk = 'low';
    const waiting = Promise.withResolvers();
    const server = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/fixture') return res.end('reviewed-endpoint');
      const body = [];
      for await (const chunk of req) body.push(chunk);
      requests.push({ path: req.url, ...JSON.parse(Buffer.concat(body).toString()) });
      if (risk === 'pending') { waiting.resolve(); return; }
      if (risk === 'too-long') return res.writeHead(413).end('Review input is too long');
      const values = { risk, authorization: 'high', scope: 'narrow', exception: 'ordinary' };
      const answers = Object.fromEntries(Object.entries(values).map(([id, choice]) =>
        [id, { type: 'choice', choice, probabilities: { [choice]: 1 }, confidence: 1 }]));
      res.end(JSON.stringify({ answers }));
    });
    server.listen(0, '127.0.0.1');
    try { await once(server, 'listening'); }
    catch (error) {
      if (process.env.REQUIRE_PROXY !== '1' && ['EPERM', 'EACCES'].includes(error.code)) return st.skip(error.code);
      throw error;
    }
    st.after(async () => {
      server.closeAllConnections();
      server.close();
      await session.prompt('/permissions manual');
      await session.prompt('/permissions reviewer codex');
    });
    const modelsPath = join(root, 'jev-models.json');
    writeFileSync(modelsPath, JSON.stringify({ providers: { typesafe: { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1/' } } }));
    const credentials = new InMemoryCredentialStore();
    await credentials.modify('typesafe', async () => ({ type: 'api_key', key: 'fixture' }));
    const modelRegistry = new ModelRegistry(await ModelRuntime.create({ modelsPath, credentials, refreshOnCreate: false }));
    const ctx = { ...session.extensionRunner.createToolContext('jev'), modelRegistry };
    await session.prompt('/permissions auto');
    panelKeys.push([/Reviewer\s+Codex/, '\r']);
    await session.prompt('/permissions');
    assert.ok(screens.at(-1).some(s => /^→ Reviewer\s+Jev/.test(s)));
    const path = join(root, 'jev-result');
    writeFileSync(path, 'original');
    const write = content => call('write', { path, content, justification: 'Update the sample',
      additional_permissions: [{ kind: 'fs.write', path }] }, ctx);
    await write('allowed');
    assert.equal(readFileSync(path, 'utf8'), 'allowed');
    assert.equal(requests[0].path, '/v1/systemone');
    assert.equal(requests[0].model, 'jev-latest');
    assert.deepEqual(requests[0].state.action.delta, { kind: 'fs.write', path });
    assert.deepEqual(Object.keys(requests[0].questions), ['risk', 'authorization', 'scope', 'exception']);
    await st.test('automatic endpoint approval enables only the reviewed call', async () => {
      const delta = { kind: 'net.connect', host: '127.0.0.1', port: server.address().port };
      const command = `curl -fsS http://${delta.host}:${delta.port}/fixture`;
      const scoped = { command, additional_permissions: [delta], justification: 'Read the local test response' };
      assert.equal((await permitScript(scoped, ctx)).content[0].text, 'reviewed-endpoint');
      assert.deepEqual(requests.at(-1).state.action.delta, delta);
      assert.ok((await call('bash', { command }, ctx)).isError);
      risk = 'critical';
      await assert.rejects(permitScript(scoped, ctx), /Reviewer denied/);
    });
    risk = 'critical';
    await assert.rejects(write('denied'), /Reviewer denied/);
    assert.equal(readFileSync(path, 'utf8'), 'allowed');
    const prompts = approvalOptions.length;
    risk = 'outside-rubric';
    await assert.rejects(write('invalid answer'), /Automatic review failed: Invalid Jev answer for risk/);
    risk = 'too-long';
    await assert.rejects(write('service error'), /Automatic review failed: .*413.*Review input is too long/);
    assert.equal(approvalOptions.length, prompts);
    assert.equal(readFileSync(path, 'utf8'), 'allowed');
    await session.prompt('/permissions manual');
    choices.push('Allow once');
    await write('approved manually');
    await session.prompt('/permissions auto');
    risk = 'pending';
    const pending = assert.rejects(write('stale'), { message: 'Permissions changed; request the action again' });
    await waiting.promise;
    await session.prompt('/permissions reviewer codex');
    await pending;
    assert.equal(readFileSync(path, 'utf8'), 'approved manually');
    assert.equal(requests.length, 7);
  });
  await t.test('a session write grant added with file read and elevation off follows the file mode', async st => {
    const path = join(root, 'editable.txt');
    const sibling = join(cwd, 'sibling.txt');
    writeFileSync(path, 'before');
    writeFileSync(sibling, 'untouched');
    st.after(async () => {
      await session.prompt('/sandbox workspace-write');
      await session.prompt('/sandbox elevation-on');
    });
    await session.prompt('/sandbox read-only');
    assertPermissionLine('file read · net whitelist · approval manual');
    await session.prompt('/sandbox elevation-off');
    const expectedLine = 'file read · net whitelist · approval deny';
    screens.length = 0;
    panelKeys.push([/Extension\s+\d+$/, '\r'], [/Add resource grant/, '\r'], [null, '\x1b']);
    edits.push('file:' + path);
    await session.prompt('/sandbox');
    assert.deepEqual(screens.map(lines => lines[1]), ['Sandbox', 'Extension', 'Extension', 'Sandbox']);
    assert.ok(!screens[0].some(line => line.includes('View network whitelist')));
    assert.ok(screens[2].some(line => line.includes('[Session]') && line.includes('file:' + path)));
    assert.ok(!screens[2].some(line => line.includes('[Config]')));
    assert.ok(screens[3].some(s => /^→ Extension\s+1$/.test(s)));
    assertPermissionLine(expectedLine);
    screens.length = 0;
    await session.prompt('/permissions rules');
    assert.ok(screens[0].some(line => line.includes('[Config]')));
    assert.ok(!screens[0].some(line => line.includes('editable.txt') || line.includes('Add resource grant')));

    assert.equal((await call('read', { path })).content[0].text, 'before');
    await assert.rejects(call('write', { path, content: 'denied' }), /read.only/i);
    await assert.rejects(call('write', { path: sibling, content: 'denied' }), /read.only/i);
    assert.ok((await call('bash', { command: 'touch new-neighbor' })).isError);
    assert.equal(readFileSync(path, 'utf8'), 'before');
    assert.equal(readFileSync(sibling, 'utf8'), 'untouched');
    assert.equal(existsSync(join(cwd, 'new-neighbor')), false);

    const request = { path, content: 'one call', additional_permissions: [{ kind: 'fs.write', path }], justification: 'Update this fixture once' };
    await assert.rejects(call('write', request), /disabled/i);
    await session.prompt('/sandbox elevation-on');
    choices.push('Deny');
    await assert.rejects(call('write', request), /User denied/);
    assert.equal(readFileSync(path, 'utf8'), 'before');
    choices.push('Allow once');
    await call('write', request);
    assert.equal(readFileSync(path, 'utf8'), 'one call');
    await assert.rejects(call('write', { path, content: 'blocked again' }), /read.only/i);
    choices.push('Deny');
    await assert.rejects(call('write', request), /User denied/);
    await session.prompt('/sandbox elevation-off');
    await session.prompt('/sandbox workspace-write');
    await call('write', { path, content: 'allowed' });
    panelKeys.push([/\[Session\]\s+file:.*editable.txt/, '\r']);
    edits.push('@file:' + path);
    await session.prompt('/sandbox grants');
    await assert.rejects(call('write', { path, content: 'denied' }), /read.only/i);
    assert.equal((await call('read', { path })).content[0].text, 'allowed');
    panelKeys.push([/\[Session\]\s+@file:.*editable.txt/, '\x1b[3~']);
    await session.prompt('/sandbox grants');
    assert.ok(!screens.at(-1).some(line => line.includes('editable.txt')));
    await assert.rejects(call('read', { path }), /ENOENT/);
    assertPermissionLine('file write · net whitelist · approval deny');
  });
  await t.test('permissions edits and deletes real grants from every source', async () => {
    for (const [remember, source] of [['Remember command:Session', 'Session'], ['Remember command:Project', 'Project']]) {
      const args = { ...elevated, command: 'printf old' };
      choices.push(remember);
      await permitScript(args);
      panelKeys.push([new RegExp(source + '.*printf old'), '\t']);
      inlineCommand('bash -c "printf new"');
      await session.prompt('/permissions rules');
      choices.push('Deny');
      await assert.rejects(permitScript(args), /denied/i);
      const changed = { ...args, command: 'printf new' };
      assert.ok(!(await permitScript(changed)).isError);
      panelKeys.push([new RegExp(source + '.*printf new'), '\x1b[3~']);
      await session.prompt('/permissions rules');
      choices.push('Deny');
      await assert.rejects(permitScript(changed), /denied/i);
    }
    const configured = () => JSON.parse(readFileSync(join(agentDir, 'settings.json')))['pi-sandbox-permissions'].permission;
    const beforeEdit = configured();
    panelKeys.push([/\[Config\]/, '\r']);
    edits.push('@file:/edited');
    await session.prompt('/permissions rules');
    assert.equal(configured().allow[0].path, '/edited');
    panelKeys.push([/\[Config\]/, '\x7f']);
    await session.prompt('/permissions rules');
    assert.deepEqual(configured(), { ...beforeEdit, allow: [] });
    assert.ok(screens.at(-1).some(s => s.includes('Add command grant')) && !screens.at(-1).some(s => /\[(Config|Project|Session)\]\s+\S/.test(s)));
    assert.deepEqual(choices, []);
  });
  await t.test('session grants survive reopening the original conversation and stay isolated from new and forked sessions', async () => {
    const path = join(root, 'session-file');
    writeFileSync(path, 'shared input');
    choices.push('Expand sandbox:Session');
    const args = { path, additional_permissions: [{ kind: 'fs.read', path }], justification: 'Read a shared input' };
    assert.equal((await call('read', args)).content[0].text, 'shared input');
    assert.ok(!(await call('bash', { command: 'cat ../session-file && test ! -e ../outside' })).isError);
    assert.ok((await call('bash', { command: 'echo failed > ../session-file' })).isError);
    choices.push('Deny');
    await assert.rejects(call('write', { ...args, content: 'failed', additional_permissions: [{ kind: 'fs.write', path }] }), /denied/i);
    assert.equal(readFileSync(path, 'utf8'), 'shared input');
    rmSync(path);
    mkdirSync(path);
    writeFileSync(join(path, 'child'), 'private');
    assert.ok((await call('bash', { command: 'cat ../session-file/child' })).isError);
    rmSync(path, { recursive: true });
    symlinkSync(join(root, 'outside'), path);
    assert.ok((await call('bash', { command: 'cat ../session-file' })).isError);
    rmSync(path);
    writeFileSync(path, 'restored');
    const saved = session.sessionManager.getSessionFile();
    const command = { ...elevated, command: 'printf session-approved' };
    choices.push('Remember command:Session');
    await permitScript(command);
    async function checkAccess(allowed) {
      const result = await call('bash', { command: 'cat ../session-file' });
      if (allowed) {
        assert.equal(result.content[0].text, 'restored');
        assert.equal((await permitScript(command)).content[0].text, 'session-approved');
      } else {
        assert.ok(result.isError);
        choices.push('Deny');
        await assert.rejects(permitScript(command), /denied/i);
      }
    }
    await reopen(SessionManager.create(cwd, sessionDir));
    await checkAccess(false);
    await reopen(SessionManager.forkFrom(saved, cwd, sessionDir));
    await checkAccess(false);
    await reopen(SessionManager.open(saved));
    await checkAccess(true);
    panelKeys.push([/\[Session\]\s+@file:.*session-file/, '\x7f']);
    await session.prompt('/sandbox grants');
    panelKeys.push([/\[Session\].*printf session-approved/, '\t']);
    inlineCommand('bash -c "printf edited"');
    await session.prompt('/permissions rules');
    await reopen(SessionManager.open(saved));
    assert.ok((await call('bash', { command: 'cat ../session-file' })).isError);
    choices.push('Deny');
    await assert.rejects(permitScript(command), /denied/i);
    assert.equal((await permitScript({ ...command, command: 'printf edited' })).content[0].text, 'edited');
    assert.deepEqual(choices, []);
  });
  await t.test('only canonical regular files and directories can expand the filesystem sandbox', async () => {
    const folder = join(root, 'shared-dir');
    mkdirSync(folder);
    const link = join(root, 'link-dir'); symlinkSync(folder, link);
    const read = path => ({ additional_permissions: [{ kind: 'fs.read', path }] });
    for (const [request, eligible] of [[read(folder), true], [read(join(agentDir, 'settings.json')), true],
      [read(link), false], [read(join(folder, 'missing')), false], [read('/dev/null'), false], [elevated, false]]) {
      choices.push('Deny');
      await assert.rejects(permitScript({ command: 'true', justification: 'Test approval choices', ...request }), /denied/i);
      assert.equal(approvalOptions.at(-1).some(s => s.startsWith('Expand') && !s.includes('unavailable')), eligible);
    }
  });
  await t.test('expanded directories serve ordinary Bash and native tools, retain nested denies and can be narrowed or revoked', async st => {
    const dir = join(root, 'expanded-tree'), locked = join(dir, 'locked'), hidden = join(dir, 'hidden');
    for (const p of [dir, locked, hidden]) mkdirSync(p);
    writeFileSync(join(locked, 'note'), 'readable'); writeFileSync(join(hidden, 'note'), 'private');
    const settingsFile = join(agentDir, 'settings.json'), original = readFileSync(settingsFile, 'utf8');
    const config = JSON.parse(original);
    config['pi-sandbox-permissions'].permission.deny = [{ kind: 'fs.write', path: locked }, { kind: 'fs.read', path: hidden }];
    const reload = () => session.extensionRunner.emit({ type: 'session_start', reason: 'reload' });
    st.after(async () => { writeFileSync(settingsFile, original); await reload(); });
    writeFileSync(settingsFile, JSON.stringify(config)); await reload();

    const path = join(dir, 'first');
    const request = { additional_permissions: [{ kind: 'fs.write', path: dir }], justification: 'Expand the fixture subtree' };
    choices.push('Expand sandbox:Project');
    await call('write', { ...request, path, content: 'one' });
    await reload();
    assert.equal((await call('read', { path })).content[0].text, 'one');
    assert.ok(!(await call('bash', { command: `mkdir '${dir}/sub' && echo two > '${dir}/sub/new'` })).isError);
    await call('write', { path: join(dir, 'sub/new'), content: 'updated' });
    assert.equal(readFileSync(join(dir, 'sub/new'), 'utf8'), 'updated');
    assert.equal((await call('read', { path: join(locked, 'note') })).content[0].text, 'readable');
    await assert.rejects(call('write', { path: join(locked, 'note'), content: 'blocked' }), /EROFS|read.only/i);
    assert.ok((await call('bash', { command: `cat '${hidden}/note'` })).isError);
    await assert.rejects(call('read', { path: join(hidden, 'note') }), /ENOENT|EACCES/);

    await session.prompt('/sandbox read-only');
    assert.equal((await call('read', { path })).content[0].text, 'one');
    assert.ok((await call('bash', { command: `touch '${dir}/blocked'` })).isError);
    choices.push('Deny'); await assert.rejects(call('write', { ...request, path, content: 'no' }), /User denied/);
    await session.prompt('/sandbox workspace-write');
    await call('write', { ...request, path, content: 'two' }); // Same directory and type: no prompt.

    panelKeys.push([/\[Project\]\s+file:.*expanded-tree \(directory/, '\r']); edits.push('@file:' + dir);
    await session.prompt('/sandbox grants');
    assert.ok((await call('bash', { command: `touch '${dir}/blocked'` })).isError);
    assert.equal((await call('read', { path })).content[0].text, 'two');
    panelKeys.push([/\[Project\]\s+@file:.*expanded-tree/, '\x7f']); await session.prompt('/sandbox grants');
    await assert.rejects(call('read', { path }), /ENOENT/);

    panelKeys.push([/Add resource grant/, '\r']); edits.push('file:' + dir);
    await session.prompt('/sandbox grants');
    await call('write', { path, content: 'three' });
    panelKeys.push([/\[Session\]\s+file:.*expanded-tree/, '\x7f']); await session.prompt('/sandbox grants');
    await assert.rejects(call('read', { path }), /ENOENT/);
  });
  await t.test('workspace file expansion survives reload and can be narrowed and removed from Grants', async () => {
    const path = join(root, 'workspace-file');
    writeFileSync(path, 'before');
    await session.prompt('/sandbox read-only');
    choices.push('Expand sandbox:Project');
    await call('write', { path, content: 'first', additional_permissions: [{ kind: 'fs.write', path }], justification: 'Update fixture' });
    await session.prompt('/sandbox grants');
    assert.ok(screens.at(-1).some(line => line.includes('[Project]') && line.includes('file:' + path)));
    await assert.rejects(call('write', { path, content: 'blocked' }), /read.only/i);
    const otherWorkspace = new RuleStore(agentDir, join(root, 'another-workspace'));
    assert.deepEqual(otherWorkspace.list(), []);
    await session.extensionRunner.emit({ type: 'session_start', reason: 'reload' });
    await session.prompt('/sandbox read-only');
    assert.equal((await call('read', { path })).content[0].text, 'first');
    await assert.rejects(call('edit', { path, edits: [{ oldText: 'first', newText: 'blocked' }] }), /EROFS/);
    assert.ok((await call('bash', { command: 'echo blocked > ../workspace-file' })).isError);
    assert.equal(readFileSync(path, 'utf8'), 'first');
    await session.prompt('/sandbox workspace-write');
    await call('edit', { path, edits: [{ oldText: 'first', newText: 'second' }] });
    assert.equal(readFileSync(path, 'utf8'), 'second');
    assert.ok(!(await call('bash', { command: 'echo again > ../workspace-file' })).isError);
    assert.equal(readFileSync(path, 'utf8'), 'again\n');
    const pending = call('bash', { command: 'echo holding > ../workspace-file; sleep 10; echo late > ../workspace-file', timeout: 12 });
    const stopped = assert.rejects(pending, /Permissions changed/);
    const deadline = Date.now() + 3000;
    while (readFileSync(path, 'utf8') !== 'holding\n' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(readFileSync(path, 'utf8'), 'holding\n');
    panelKeys.push([/\[Project\]\s+file:.*workspace-file/, '\r']);
    edits.push('@file:' + path);
    await session.prompt('/sandbox grants');
    await stopped;
    assert.equal((await call('read', { path })).content[0].text.trim(), 'holding');
    assert.ok((await call('bash', { command: 'echo failed > ../workspace-file' })).isError);
    panelKeys.push([/\[Project\]\s+@file:.*workspace-file/, '\x7f']);
    await session.prompt('/sandbox grants');
    assert.ok((await call('bash', { command: 'cat ../workspace-file' })).isError);
    await session.prompt('/sandbox workspace-write');
  });
  await t.test('adding, editing and deleting a network grant controls a real proxied request', async t => {
    const origin = http.createServer((_req, res) => res.end('resource-grant'));
    origin.listen(0, '127.0.0.1');
    try { await once(origin, 'listening'); }
    catch (error) {
      if (process.env.REQUIRE_PROXY !== '1' && ['EPERM', 'EACCES'].includes(error.code)) return t.skip(error.code);
      throw error;
    }
    t.after(() => origin.close());
    const endpoint = '127.0.0.1:' + origin.address().port;
    const curl = (request = {}) => request.additional_permissions ? permitScript({ command: 'curl -fsS http://' + endpoint, ...request }) : call('bash', { command: 'curl -fsS http://' + endpoint });
    const net = { kind: 'net.connect', host: '127.0.0.1', port: origin.address().port };
    const scoped = { additional_permissions: [net], justification: 'Contact this local fixture' };
    await t.test('mixed filesystem and endpoint elevation is all-or-nothing and scoped to this call', async () => {
      const path = join(root, 'net-input');
      writeFileSync(path, 'mixed-');
      const other = 'http://127.0.0.1:' + (net.port % 65535 + 1);
      const mixed = { justification: 'Read the fixture and contact its local endpoint',
        additional_permissions: [{ kind: 'fs.read', path }, net],
        command: `touch mixed-ran && cat ../net-input && curl -fsS --proxytunnel http://${endpoint} && ` +
          `test "$(curl -s -o /dev/null -w '%{http_code}' ${other})" = 403 && test ! -e ../outside` };
      choices.push('Deny');
      await assert.rejects(curl(mixed), /User denied/);
      assert.equal(existsSync(join(cwd, 'mixed-ran')), false);
      choices.push('Allow once');
      assert.equal((await curl(mixed)).content[0].text, 'mixed-resource-grant');
      assert.ok(existsSync(join(cwd, 'mixed-ran')));
      await assert.rejects(call('read', { path }), /ENOENT/);
      assert.ok((await curl()).isError);
      await assert.rejects(curl({ ...scoped, sandbox_permissions: 'require_escalated' }), /either scoped or unsandboxed/);
      await session.prompt('/sandbox elevation-off');
      await assert.rejects(curl(scoped), /disabled/);
      await session.prompt('/sandbox elevation-on');
      await session.prompt('/sandbox blacklist');
      assert.ok((await curl()).isError, 'unlisted loopback must not become public in blacklist mode');
      await session.prompt('/sandbox whitelist');
    });
    assert.ok((await curl()).isError);
    panelKeys.push([/Add resource grant/, '\r']);
    edits.push('net:' + endpoint);
    await session.prompt('/sandbox grants');
    assert.equal((await curl()).content[0].text, 'resource-grant');
    assert.equal((await curl(scoped)).content[0].text, 'resource-grant'); // Already in the session sandbox.
    await session.prompt('/sandbox off');
    assert.ok((await curl()).isError);
    await assert.rejects(curl(scoped), /network is off/);
    await session.prompt('/sandbox whitelist');
    panelKeys.push([/\[Session\]\s+net:/, '\r']);
    edits.push('net:example.org');
    await session.prompt('/sandbox grants');
    assert.ok((await curl()).isError);
    panelKeys.push([/net:example.org:443/, '\r']);
    edits.push('net:' + endpoint);
    await session.prompt('/sandbox grants');
    assert.equal((await curl()).content[0].text, 'resource-grant');
    panelKeys.push([/\[Session\]\s+net:/, '\x7f']);
    await session.prompt('/sandbox grants');
    assert.ok((await curl()).isError);
    choices.push('Remember command:Session');
    assert.equal((await curl(scoped)).content[0].text, 'resource-grant');
    assert.equal((await curl(scoped)).content[0].text, 'resource-grant'); // Same tool call, no new decision.
    assert.ok((await curl()).isError); // Not an ambient network grant.
    choices.push('Expand sandbox:Project');
    assert.equal((await curl({ ...scoped, command: 'curl -fsS --proxytunnel http://' + endpoint })).content[0].text, 'resource-grant');
    assert.equal((await curl()).content[0].text, 'resource-grant');
    panelKeys.push([/\[Project\]\s+net:/, '\x7f']);
    await session.prompt('/sandbox grants');
    assert.ok((await curl()).isError);
    panelKeys.push([/\[Session\].*curl.*net:/, '\x7f']);
    await session.prompt('/permissions rules');
    choices.push('Deny');
    await assert.rejects(curl(scoped), /User denied/);
  });
  await t.test('author, re-scope and edit an explicit command without expanding the ordinary sandbox', async () => {
    const first = join(root, 'menu-first'), second = join(root, 'menu-second');
    writeFileSync(first, 'first'); writeFileSync(second, 'row-17\n');
    const project = new RuleStore(agentDir, cwd), global = new RuleStore(agentDir, ['global']);
    const menu = () => session.prompt('/permissions grants');
    const run = command => call('bash', { command });
    const permit = (path, ...argv) => ['permit', '@file:' + path, '--', ...argv].map(quote).join(' ');
    const denied = async command => { choices.push('Deny'); const r = await run(command); assert.ok(r.isError); assert.match(r.content[0].text, /User denied/); };
    const firstEntry = /\[Project\].*cat.*menu-first/;
    panelKeys.push([/Add command grant/, ' '], [/Add command grant.*Project/, '\r']);
    edits.push('@file:' + first); inlineCommand('cat ' + first); await menu();
    const firstRule = project.list().find(r => r.match?.resources.includes('@file:' + first));
    assert.ok(firstRule); assert.equal(firstRule.match.binding.invocation, 'cat');
    assert.equal((await run(permit(first, 'cat', first))).content[0].text, 'first');
    await denied(permit(first, 'cat', second)); await denied('printf x | ' + permit(first, 'cat', first));
    assert.ok((await run('cat ' + quote(first))).isError);
    // No editor or confirmation for a scope-only move. Crossing Global
    // changes only the workspace binding; the command and input stay sealed.
    panelKeys.push([firstEntry, ' '], [/Project → Global/, '\x1b']); await menu();
    assert.ok(!project.list().some(r => r.key === firstRule.key));
    assert.deepEqual(global.list().find(r => r.match?.resources.includes('@file:' + first)).match, { ...firstRule.match, workspace: null });
    assert.equal((await run(permit(first, 'cat', first))).content[0].text, 'first');
    await denied('printf x | ' + permit(first, 'cat', first));
    assert.ok((await run('cat ' + quote(first))).isError);
    panelKeys.push([/\[Global\].*cat.*menu-first/, ' '], [/Global → Session/, ' '], [/Global → Project/, '\x1b']); await menu();
    assert.ok(project.list().some(r => r.key === firstRule.key)); assert.ok(!global.list().some(r => r.match?.resources.includes('@file:' + first)));
    panelKeys.push([firstEntry, '\r']); edits.push('@file:' + second); await menu();
    await denied(permit(first, 'cat', first));
    panelKeys.push([/\[Project\].*cat.*menu-second/, ' '], [/Project → Global/, '\t']);
    inlineCommand(`/grep -F -- row-[0-9]+ ${second}/`); await menu();
    assert.ok(!project.list().some(r => r.match?.resources.includes('@file:' + second)));
    const rule = global.list().find(r => r.match?.resources.includes('@file:' + second));
    assert.equal(rule.match.workspace, null); assert.equal(rule.match.binding.invocation, 'grep');
    assert.equal(rule.match.command, `/grep -F -- row-[0-9]+ ${second}/`);
    assert.equal((await run(permit(second, 'grep', '-F', '--', 'row-17', second))).content[0].text, 'row-17\n');
    await denied(permit(second, 'cat', first)); await denied(permit(second, 'grep', '-F', '--', 'row-17x', second));
    panelKeys.push([/\[Global\].*grep.*menu-second/, '\x7f']); await menu();
    assert.ok(!global.list().some(r => r.key === rule.key));
  });
  await t.test('leaving Extension re-scopes ambient access for ordinary calls in another Pi workspace', async st => {
    const file = join(root, 'scope-cycle'); writeFileSync(file, 'scope');
    const menu = () => session.prompt('/sandbox extension');
    const global = new RuleStore(agentDir, ['global']), local = RuleStore.forSession(agentDir, cwd, manager);
    panelKeys.push([/Add resource grant/, ' '], [/Add resource grant.*Project/, ' '], [/Add resource grant.*Global/, '\r']);
    edits.push('@file:' + file); await menu(); assert.ok(global.list().some(r => r.resource?.path === file));
    assert.equal((await call('read', { path: file })).content[0].text, 'scope');
    const otherCwd = join(root, 'scope-cycle-work'); mkdirSync(otherCwd);
    const other = await open(SessionManager.inMemory(otherCwd), otherCwd);
    st.after(() => other.dispose()); await other.bindExtensions({ mode: 'tui', uiContext: { ...ui, setWidget: makeWidget } });
    const otherRead = () => other.getToolDefinition('read').execute('other', { path: file }, undefined, undefined, other.extensionRunner.createToolContext('other'));
    assert.equal((await otherRead()).content[0].text, 'scope');
    panelKeys.push([/Extension\s+\d+$/, '\r'], [/\[Global\].*scope-cycle/, ' '], [/Global → Session/, '\x1b']);
    await session.prompt('/sandbox');
    assert.ok(!global.list().some(r => r.resource?.path === file)); assert.ok(local.list().some(r => r.resource?.path === file));
    assert.equal((await call('read', { path: file })).content[0].text, 'scope');
    await assert.rejects(otherRead(), /ENOENT/);
    panelKeys.push([/\[Session\].*scope-cycle/, '\x7f']); await menu(); await assert.rejects(call('read', { path: file }), /ENOENT/);
  });
  await t.test('editing the resources and path slot of a native grant leaves its sealed write content intact', async () => {
    const a = join(root, 'native-old'), b = join(root, 'native-new');
    writeFileSync(a, 'before'); writeFileSync(b, 'before');
    const write = (path, content) => call('write', { path, content, additional_permissions: [{ kind: 'fs.write', path }], justification: 'Test the exact fixture payload' });
    choices.push('Remember command:Session'); await write(a, 'bound payload');
    panelKeys.push([/\[Session\].*write.*native-old/, '\r']); edits.push('file:' + b); await session.prompt('/permissions grants');
    panelKeys.push([/\[Session\].*write.*native-new/, '\t']); inlineCommand('write ' + b); await session.prompt('/permissions grants');
    choices.push('Deny'); await assert.rejects(write(a, 'bound payload'), /User denied/);
    choices.push('Deny'); await assert.rejects(write(b, 'other payload'), /User denied/); assert.equal(readFileSync(b, 'utf8'), 'before');
    await write(b, 'bound payload'); assert.equal(readFileSync(b, 'utf8'), 'bound payload');
    const stored = RuleStore.forSession(agentDir, cwd, manager).list().find(r => r.match?.resources.includes('file:' + b));
    assert.doesNotMatch(JSON.stringify(stored), /bound payload/);
    panelKeys.push([/\[Session\].*write.*native-new/, '\x7f']); await session.prompt('/permissions grants');
  });
  await t.test('remembered rule survives a fresh extension session; broader arguments still ask', async () => {
    const args = { ...elevated, command: 'printf remembered' };
    choices.push('Remember command:Project');
    await permitScript(args);
    await session.extensionRunner.emit({ type: 'session_start', reason: 'reload' });
    await permitScript(args);
    choices.push('Deny');
    await assert.rejects(permitScript({ ...args, command: 'printf different' }), /denied/i);
  });
});
