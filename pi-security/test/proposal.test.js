import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getKeybindings } from '@earendil-works/pi-tui';
import { prepareExec } from '../src/broker.js';
import { settings } from '../src/config.js';
import { ExecutionController, executionPolicy } from '../src/controller.js';
import { Gateway } from '../src/gateway.js';
import { parseResource, resourceRule } from '../src/rules.js';

function proposal(t, reviewer) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-proposal-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runtime = { agentDir: cwd }, file = join(cwd, 'sample'), sub = join(cwd, 'sub');
  mkdirSync(sub); writeFileSync(file, 'untouched');
  const gate = new Gateway(cwd, cwd, settings({ permission: reviewer ? { reviewer } : { defaultMode: 'manual' } }));
  const controller = new ExecutionController(gate, runtime);
  const output = [], notices = [], prompts = [];
  gate.onUpdate = message => notices.push(message);
  const ctx = { hasUI: true, mode: 'rpc', sessionManager: { getBranch: () => [] }, model: { provider: 'fixture', id: 'test' },
    ui: { select: (...args) => { prompts.push(args); return 'Deny'; } } };
  const parent = { tool: 'bash', id: 'parent', cwd, args: { command: 'synthetic proposal source' } };
  const message = { reason: 'synthetic proposal reason', resources: ['@file:' + file], cwd: sub };
  const prepare = fields => prepareExec(parent, { ...message, ...fields }, runtime);
  const propose = (rule, more = {}, signal) => {
    const job = prepare({ proposal: rule, ...more });
    assert.equal(job.action.tool, 'grant'); assert.equal(job.argv, undefined); assert.equal(job.input, undefined);
    return controller.execute(ctx, job.action, job.request, job.argv, { stdout: b => output.push(b.toString()), signal });
  };
  const ask = (argv, more = {}) => {
    const job = prepare({ program: 'grep', argv, stdin: '', ...more });
    return gate.authorize({ hasUI: false }, { ...job.action, ...executionPolicy(gate, false) }, job.request.additional_permissions, 'test');
  };
  return { cwd, gate, ctx, file, sub, prepare, propose, ask, output, notices, prompts, controller };
}

const pattern = '/grep -F -- T-[0-9]+/';
const verdict = (text = '{"outcome":"allow"}', stopReason = 'stop') => ({ result: async () => ({ stopReason, content: [{ type: 'text', text }] }) });
const answers = (scope = 'narrow') => Object.fromEntries(Object.entries({ risk: 'low', authorization: 'unknown', scope, exception: 'ordinary' })
  .map(([k, choice]) => [k, { type: 'choice', choice }]));

for (const reviewer of ['codex', 'self', 'jev']) test(`${reviewer} reviews the full grant, saves Session only, and a later exec needs all original bindings`, async t => {
  const f = proposal(t, reviewer), { gate, ctx } = f;
  const reviews = [];
  ctx.modelRegistry = {
    getAll: () => [], find: () => ({ id: 'codex-auto-review' }), findOfType: () => ({ id: 'jev-latest' }),
    streamSimple: (_, { systemPrompt, messages }, options) => {
      assert.equal(messages.length, 1); assert.equal(options.disableContinuation, true); assert.ok(!options.sessionId);
      reviews.push({ policy: systemPrompt, action: JSON.parse(messages[0].content.split('>>> PERMISSION REQUEST START\n')[1].split('\n>>>')[0]) });
      return verdict();
    },
    classify: async (_, { state }) => { reviews.push(state); return { stopReason: 'stop', answers: answers() }; },
  };
  assert.equal(await f.propose(pattern), 0);
  assert.deepEqual(f.output, ['Command grant approved [Session]. No command ran.\n']);
  assert.equal(reviews.length, 1); const { policy, action } = reviews[0];
  assert.match(policy, /Reusable command grant review/); assert.match(policy, /future matching calls/);
  assert.equal(action.operation, 'save_command_grant'); assert.equal(action.reusable, true); assert.equal(action.execute, false);
  assert.equal(action.scope, 'Session'); assert.equal(action.stdin, 'empty'); assert.equal(action.command, pattern);
  assert.equal(action.args.commandRegex, pattern.slice(1, -1)); assert.equal(action.runCwd, f.sub);
  assert.equal(action.origin.command, 'synthetic proposal source'); assert.equal(action.justification, 'synthetic proposal reason');
  assert.deepEqual(action.grants, [{ kind: 'fs.read', path: f.file }]); assert.match(action.executable.path, /\/grep$/);
  assert.equal(gate.session.list().length, 1); assert.deepEqual(gate.rules.list(), []); assert.deepEqual(gate.global.list(), []);
  assert.deepEqual(gate.resources(), []); assert.equal(f.notices.length, 1); assert.match(f.notices[0], /matching explicit requests only \[Session\]/);
  assert.doesNotMatch(f.notices[0], /-F|synthetic/); assert.match(gate.audit.at(-1), /grant.*command grant \[Session\]/);
  await f.propose(pattern); assert.equal(reviews.length, 2, 'execution grants cannot approve saving grants'); assert.equal(f.notices.length, 1);
  gate.permissionMode = 'manual'; const args = ['-F', '--', 'T-42'];
  await f.ask(args); assert.match(gate.audit.at(-1), /session command grant/);
  for (const patch of [{ argv: [...args, '--extra'] }, { cwd: f.cwd }, { stdin: 'not empty' }, { resources: ['file:' + f.file] }]) {
    await assert.rejects(f.ask(args, patch), /User approval required/);
  }
  assert.deepEqual(f.prompts, []);
});

test('manual proposals offer only Deny or Remember with Space for scope, without launching the program', async t => {
  const f = proposal(t), script = join(f.sub, 'example'), marker = join(f.cwd, 'ran');
  writeFileSync(script, '#!/bin/sh\ntouch ' + marker, { mode: 0o700 });
  let panel;
  f.ctx.mode = 'tui';
  f.ctx.ui.custom = factory => new Promise(resolve => {
    panel = factory({ terminal: { rows: 32 }, requestRender() {} }, { fg: (_, s) => s, bold: s => s }, getKeybindings(), resolve);
  });
  const key = s => panel.handleInput(s), frame = () => panel.render(100).join('\n');
  const run = () => f.propose('./example "test data"');
  const denied = assert.rejects(run(), /User denied/);
  assert.match(frame(), /No command will run now/); assert.match(frame(), /→ Deny\n  Remember command \[Session\]/);
  assert.doesNotMatch(frame(), /Allow once|Expand sandbox/); key('\r'); await denied;
  assert.deepEqual(f.notices, []);
  const pending = run(); key('\x1b[B'); key(' '); key(' '); assert.match(frame(), /→ Remember command \[Global\]/);
  assert.deepEqual(f.gate.global.list(), []); key('\r'); assert.equal(await pending, 0);
  const [saved] = f.gate.global.list(); assert.equal(saved.match.workspace, null);
  assert.equal(saved.match.command, './example "test data"'); assert.equal(saved.match.binding.subdir, 'sub');
  assert.match(f.output[0], /Global/); assert.equal(existsSync(marker), false); assert.deepEqual(f.gate.resources(), []);
});

test('broker refuses mixed grant frames, scope injection, unknown programs and malformed proposals before review', async t => {
  const f = proposal(t);
  for (const fields of [{ scope: 'Global' }, { argv: [] }, { program: 'grep' }, { stdin: '' }, { proposal: '/grep [/' },
    { proposal: '/.*/' }, { proposal: 'no-such-program-for-grants' }, { resources: ['host', 'net:demo.invalid'] },
    { proposal: null }, { proposal: 'grep\n--' }, { cwd: '/' }]) assert.throws(() => f.prepare({ proposal: pattern, ...fields }));
  await assert.rejects(f.propose('/bash -c .*/'), /literal/);
  await assert.rejects(f.propose('cat', { resources: ['file:' + f.cwd + '/missing'] }), /canonical/);
  const normal = f.prepare({ program: 'echo', argv: ['-p', '--'], stdin: '' });
  assert.equal(normal.action.tool, 'exec'); assert.deepEqual(normal.argv.slice(-2), ['-p', '--']);
  assert.deepEqual(f.prompts, []); assert.deepEqual(f.gate.session.list(), []);
});

test('proposals cannot inherit command, configured, network or ambient approval, nor override ceilings', async t => {
  const f = proposal(t), { gate } = f, file = '@file:' + f.file;
  for (const resource of ['net:pypi.org', file]) {
    gate.config.permission.allow.push(parseResource(resource));
    await assert.rejects(f.propose(pattern, { resources: [resource] }), /User denied/);
    gate.config.permission.allow.pop();
  }
  gate.session.save(resourceRule(parseResource(file))); await assert.rejects(f.propose(pattern), /User denied/);
  gate.config.sandbox.allowUnsandboxedCommands = false;
  await assert.rejects(f.propose(pattern, { resources: ['host'] }), /disabled/);
  gate.networkMode = 'off'; await assert.rejects(f.propose(pattern, { resources: ['net:pypi.org'] }), /network is off/);
  gate.config.permission.deny.push(parseResource(file)); await assert.rejects(f.propose(pattern), /denied by rule/);
  gate.escalation = false; await assert.rejects(f.propose(pattern), /approval deny/);
  assert.equal(f.prompts.length, 3); assert.deepEqual(f.notices, []); assert.equal(gate.session.list().length, 1);
});

test('review failure, denial, revocation and post-review target changes cannot leave a grant or fall back to manual', async t => {
  const f = proposal(t, 'codex'), { gate, ctx } = f;
  const reply = fn => { ctx.modelRegistry = { getAll: () => [], find: () => ({}), streamSimple: fn }; };
  reply(() => verdict('{"outcome":"deny"}')); await assert.rejects(f.propose(pattern), /Reviewer denied/);
  reply(() => verdict('prose {"outcome":"allow"}')); await assert.rejects(f.propose(pattern), /Invalid review verdict/);
  reply(() => verdict(undefined, 'length')); await assert.rejects(f.propose(pattern), /Incomplete command grant review/);
  reply(() => ({ result: () => new Promise(() => {}) }));
  const pending = f.propose(pattern); gate.revokeElevation(); await assert.rejects(pending, /Permissions changed/);
  const script = join(f.sub, 'sample'); writeFileSync(script, '#!/bin/sh\ntrue', { mode: 0o700 });
  reply(() => { writeFileSync(script, '#!/bin/sh\necho changed'); return verdict(); });
  await assert.rejects(f.propose('./sample'), /Executable changed/);
  reply(() => { rmSync(f.file); mkdirSync(f.file); return verdict(); });
  await assert.rejects(f.propose(pattern), /Requested resource changed/);
  assert.deepEqual(f.prompts, []); assert.deepEqual(f.notices, []); assert.deepEqual(f.output, []);
  assert.deepEqual(gate.session.list(), []); assert.deepEqual(gate.rules.list(), []); assert.deepEqual(gate.global.list(), []);
});

test('Jev must rate a reusable grant narrow, and a stale network policy cannot be saved after review', async t => {
  const f = proposal(t, 'jev');
  f.ctx.modelRegistry = { findOfType: () => ({ id: 'jev-latest' }), classify: async () => ({ stopReason: 'stop', answers: answers('broad') }) };
  await assert.rejects(f.propose('/grep .*/'), /Reviewer denied: .*narrow scope/);
  f.ctx.modelRegistry.classify = () => new Promise(() => {});
  const pending = f.propose(pattern); f.controller.setNetwork('off');
  await assert.rejects(pending, /Network mode changed/);
  assert.deepEqual(f.notices, ['network: whitelist → off.']); assert.deepEqual(f.gate.session.list(), []);
});
