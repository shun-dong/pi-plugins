import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getKeybindings, visibleWidth } from '@earendil-works/pi-tui';
import { settings } from '../src/config.js';
import { Gateway } from '../src/gateway.js';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-approval-view-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { defaultMode: 'manual' } }));
  const terminal = { rows: 10, columns: 32 };
  let component;
  const custom = (factory, { overlay, blocked }) => {
    assert.equal(overlay, true);
    assert.equal(blocked.kind, 'permission');
    const answer = Promise.withResolvers();
    component = factory({ terminal, requestRender() {} }, { fg: (_, s) => s, bold: s => s }, getKeybindings(), answer.resolve);
    return answer.promise.finally(() => component.dispose());
  };
  function render() {
    const rows = component.render(terminal.columns);
    assert.ok(rows.length <= terminal.rows);
    assert.ok(rows.every(line => !line.includes('\n') && visibleWidth(line) <= terminal.columns));
    return rows;
  }
  return {
    gate, cwd, terminal, key: key => component.handleInput(key), render,
    frame() {
      const rows = render();
      assert.ok(rows.every(line => !line.replaceAll('\x1b[0m', '').includes('\x1b')));
      return rows;
    },
    ask(action, delta) {
      return gate.authorize({ hasUI: true, mode: 'tui', ui: { custom } }, { cwd, ...action }, delta,
        'Inspect the requested change', undefined, { agentDir: cwd });
    },
    request(tool, args) {
      const delta = tool === 'bash' ? { kind: 'unsandboxed' } : { kind: 'fs.write', path: args.path };
      return gate.authorize({ hasUI: true, mode: 'tui', ui: { custom } }, { cwd, tool, args, grants: [delta] }, delta,
        'Inspect the requested change');
    },
  };
}

test('long commands and large writes can be read to the last line with approval controls in view', async t => {
  const f = fixture(t);
  const words = Array.from({ length: 300 }, (_, i) => `item-${String(i).padStart(3, '0')}`);
  for (const [tool, args] of [
    ['bash', { command: 'printf ' + words.join(' ') + ' COMMAND-END' }],
    ['write', { path: '/sample', content: words.map(w => w + ' 界'.repeat(20)).join('\n') + '\n\x1b[31mWRITE-END' }],
  ]) {
    const pending = f.request(tool, args);
    const tail = tool === 'bash' ? 'COMMAND-END' : 'WRITE-END';
    const seen = [];
    for (let pages = 0; ; pages++) {
      const frame = f.frame();
      assert.ok(frame.includes('→ Deny'));
      assert.match(frame.at(-1), /PgUp\/PgDn/);
      seen.push(...frame);
      if (frame.some(s => s.includes(tail))) break;
      assert.ok(pages < 500, 'end of request is unreachable');
      f.key('\x1b[6~');
    }
    const text = seen.join('\n');
    for (const w of words) assert.ok(text.includes(w), w);
    if (tool === 'write') assert.ok(text.includes('\\u001b'));
    f.key('\x1b[5~');
    assert.ok(!f.frame().some(s => s.includes(tail)));
    Object.assign(f.terminal, { rows: 5, columns: 22 });
    f.key('\x1b[H');
    assert.ok(f.frame().some(s => s.includes('Requested access:')));
    f.key('\x1b[B');
    assert.ok(f.frame().includes('→ Allow once'));
    f.key('\r');
    await pending;
    Object.assign(f.terminal, { rows: 10, columns: 32 });
  }
  assert.deepEqual(f.gate.session.list(), []);
});

test('Esc and revocation dismiss the manual TUI without remembering a decision', async t => {
  const f = fixture(t);
  const denied = assert.rejects(f.request('bash', { command: 'pwd' }), /User denied/);
  f.key('\x1b');
  await denied;
  const revoked = assert.rejects(f.request('bash', { command: 'pwd' }), /Permissions changed/);
  f.gate.invalidate();
  await revoked;
  assert.deepEqual(f.gate.rules.list(), []);
});

test('Space cycles all three scopes independently; Tab only edits a draft before Enter', async t => {
  const f = fixture(t);
  Object.assign(f.terminal, { rows: 22, columns: 120 });
  const path = join(f.cwd, 'testfile');
  writeFileSync(path, 'fixture');
  const pending = f.request('write', { path, content: 'must-not-be-persisted' });
  const down = () => f.key('\x1b[B'), up = () => f.key('\x1b[A');
  const selected = () => f.frame().find(line => line.startsWith('→ '));
  const empty = () => Object.values(f.gate.stores()).every(store => store.list().length === 0);
  assert.equal(selected(), '→ Deny');
  down(); down();
  for (const name of ['Session', 'Project', 'Global', 'Session', 'Project', 'Global']) {
    assert.match(selected(), new RegExp(`Remember command \\[${name}\\]`)); f.key(' ');
  }
  down(); assert.match(selected(), /Expand sandbox \[Session\]/); f.key(' ');
  up(); assert.match(selected(), /Remember command \[Session\]/);
  f.key(' '); f.key(' '); f.key('\t');
  // A matcher editor is not an approval, even if Enter accepts the edited text.
  for (let i = 0; i < 8; i++) { f.key('\x15'); f.key('\x7f'); }
  f.key('\x1b[200~' + '/.*testfile/' + '\x1b[201~');
  f.key('\r');
  const rows = f.frame(), index = rows.indexOf('  Deny');
  assert.equal(rows[index - 1], 'Match  /.*testfile/');
  assert.deepEqual(rows.slice(index, index + 4), ['  Deny', '  Allow once', '→ Remember command [Global]', '  Expand sandbox [Project]']);
  assert.ok(empty());
  down(); assert.match(selected(), /Expand sandbox \[Project\]/);
  up(); f.key('\t'); f.key('\x1b');
  assert.ok(f.frame().includes('Match  /.*testfile/'));
  f.key('\r'); await pending;
  assert.equal(f.gate.global.list()[0].match.command, '/.*testfile/');
  assert.doesNotMatch(JSON.stringify(f.gate.global.list()), /must-not-be-persisted/);
  assert.deepEqual(f.gate.rules.list(), []); assert.deepEqual(f.gate.session.list(), []);
});

test('command validation stays on the same screen, keeps focus on errors, and fits short terminals', async t => {
  const f = fixture(t);
  const denied = assert.rejects(f.request('write', { path: '/note', content: 'test' }), /User denied/);
  f.key('\x1b[B'); f.key('\x1b[B'); f.key('\t');
  Object.assign(f.terminal, { rows: 24, columns: 80 });
  const wide = f.render();
  assert.equal(wide[0], 'Approval · write'); assert.ok(wide.some(s => s.includes('Matches current request')));
  assert.ok(wide.find(s => s.includes('→ Remember command')));
  f.key('\x1b[200~two\nlines\x1b[201~'); f.key('\r');
  assert.match(f.render().join('\n'), /Paste one line/);
  const replace = text => { f.key('\x15'); f.key('\x1b[200~' + text + '\x1b[201~'); };
  replace('/write [/'); assert.match(f.render().join('\n'), /Invalid regex/); f.key('\r');
  replace('/write other/'); assert.match(f.render().join('\n'), /does not match/); f.key('\r');
  replace('write /note'); assert.match(f.render().join('\n'), /Matches current request/);
  Object.assign(f.terminal, { rows: 8, columns: 36 });
  const small = f.render();
  assert.deepEqual(small.slice(-5, -1), ['  Deny', '  Allow once', '→ Remember command [Session]', '  Expand sandbox [unavailable]']);
  Object.assign(f.terminal, { rows: 6, columns: 36 });
  const short = f.render(); assert.ok(short.some(s => s.includes('/note')));
  assert.match(short.at(-1), /Enter keep/);
  f.key('\x1b'); f.key('\x1b'); await denied;
});

test('an unavailable expansion is visible but cannot confirm; revoking in the editor saves nothing', async t => {
  const f = fixture(t);
  Object.assign(f.terminal, { rows: 15, columns: 80 });
  const denied = assert.rejects(f.request('bash', { command: 'pwd' }), /Permissions changed/);
  for (let i = 0; i < 3; i++) f.key('\x1b[B');
  f.key(' '); f.key('\r');
  assert.ok(f.frame().includes('→ Expand sandbox [unavailable]'));
  f.key('\x1b[A'); f.key('\t'); f.gate.invalidate();
  await denied;
  for (const store of Object.values(f.gate.stores())) assert.deepEqual(store.list(), []);
});

test('only entering the inline editor suggests a regex, and it never changes the default exact grant', async t => {
  const f = fixture(t);
  Object.assign(f.terminal, { rows: 16, columns: 96 });
  const request = message => f.ask({ tool: 'exec', executable: { path: '/usr/bin/git', stamp: 'example' },
    args: { program: 'git', argv: ['commit', '-m', message] }, stdinHash: 'empty' }, { kind: 'fs.write', path: f.cwd });
  const select = () => { f.key('\x1b[B'); f.key('\x1b[B'); };
  const first = request('private message'); select();
  assert.ok(f.frame().includes('Match  git commit -m "private message"'));
  f.key('\r'); await first;
  assert.equal(f.gate.session.list()[0].match.command, 'git commit -m "private message"');
  const pending = request('fix docs'); select(); f.key('\t');
  assert.ok(f.render().some(s => s.includes('/git commit -m "[^"]*"/')));
  f.key('\t'); assert.ok(f.render().some(s => s.startsWith('Match') && s.includes('"fix docs"')));
  f.key('\t'); f.key('\r'); assert.equal(f.gate.session.list().length, 1);
  assert.ok(f.frame().includes('Match  /git commit -m "[^"]*"/'));
  f.key('\r'); await pending;
  assert.equal(f.gate.session.list()[1].match.command, '/git commit -m "[^"]*"/');
  assert.doesNotMatch(JSON.stringify(f.gate.session.list()), /fix docs/);
  await request('different message');
});
