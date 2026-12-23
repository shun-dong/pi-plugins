import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { settings } from '../src/config.js';
import { proxyPolicy } from '../src/network.js';
import { Gateway } from '../src/gateway.js';
import { commandRule, editCommand, matchesCommand } from '../src/matching.js';
import { reviewAction } from '../src/reviewer.js';
import { evidenceLines } from '../src/guardian/transcript.js';
import { runtimeUpdates, updateType } from '../src/updates.js';
import { parseResource, resourceRule, RuleStore } from '../src/rules.js';

test('pi no-session grants work in memory without writing a session store', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-ephemeral-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = RuleStore.forSession(dir, dir, SessionManager.inMemory(dir));
  const grant = resourceRule(parseResource('net:example.org'));
  store.save(grant);
  assert.deepEqual(store.list(), [grant]);
  assert.deepEqual(RuleStore.forSession(dir, dir, SessionManager.inMemory(dir)).list(), []);
  store.change(grant, undefined);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(readdirSync(dir), []);
});

test('resource syntax identifies exact file and endpoint grants', () => {
  for (const input of ['file:/path with spaces', '@file:/example:443', 'net:example.org:8443']) {
    assert.equal(resourceRule(parseResource(input)).label, input);
  }
  assert.equal(resourceRule(parseResource('net:Example.ORG')).label, 'net:example.org:443');
  for (const input of ['&file:/old-spelling', 'file:relative', '@file:/dir/../file', 'net:*.example.org', 'net:example.org:65536', 'net:https://example.org']) {
    assert.throws(() => parseResource(input));
  }
});

test('explicit file and endpoint denies take precedence over saved workspace and session resources', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-resource-policy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { deny: [parseResource('@file:/data/private'), parseResource('file:/data/locked')] },
    sandbox: { network: { deny: [{ host: 'example.org', port: 443 }] } } }));
  const net = resourceRule(parseResource('net:example.org'));
  gate.session.save(net);
  gate.rules.save(resourceRule(parseResource('file:/data/private/input')));
  gate.rules.save(resourceRule(parseResource('@file:/data/public')));
  assert.deepEqual(gate.resources(), [parseResource('@file:/data/public')]);
  gate.session.save(resourceRule(parseResource('file:/data/locked/input')));
  assert.ok(gate.resources().some(d => d.path === '/data/locked/input' && d.kind === 'fs.read'));
  assert.ok(gate.session.list().some(rule => rule.label === 'file:/data/locked/input'));
});

test('a remembered command binds the full argv, executable identity, policy, cwd relative to workspace, and stdin', () => {
  const action = { tool: 'exec', cwd: '/project', executable: { path: '/usr/bin/grep', stamp: 'abc' },
    args: { program: 'grep', argv: ['--', '--ticket-42'] }, stdinHash: 'empty', profile: 'read-only' };
  const resource = '@file:/data';
  const exact = commandRule(action, [resource]);
  const custom = editCommand(exact, '/grep -- --ticket-[0-9]+/', true);
  const match = (change, labels = [resource]) => matchesCommand(custom.match, commandRule({ ...action, ...change }, labels).match);
  assert.ok(match({ args: { program: 'grep', argv: ['--', '--ticket-7'] } }));
  for (const argv of [['--ticket-7'], ['--', '--ticket-7', 'more'], ['--', '--ticket-7x'], ['--', 'x--ticket-7'], ['--', '--ticket-7\n']]) {
    assert.equal(match({ args: { program: 'grep', argv } }), false);
  }
  for (const change of [{ profile: 'workspace-write' }, { stdinHash: 'different' }, { runCwd: '/project/sub' },
    { executable: { path: '/usr/bin/grep', stamp: 'new' } }, { args: { program: 'other', argv: action.args.argv } }]) assert.equal(match(change), false);
  assert.equal(match({}, ['file:/data']), false);
  assert.throws(() => editCommand(exact, '/bad[/', true));
});

test('changing modes during approval invalidates the pending decision', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-permissions-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { defaultMode: 'manual' } }));
  const ui = Promise.withResolvers();
  const ctx = { hasUI: true, sessionManager: { getSessionId: () => 'test' }, ui: { select: () => ui.promise } };
  const pending = gate.authorize(ctx, { id: '1', tool: 'bash', args: { command: 'pwd' }, cwd }, { kind: 'unsandboxed' },
    'Test pending approval');
  gate.invalidate();
  ui.resolve('Remember command');
  await assert.rejects(pending, /Permissions changed/);
  assert.deepEqual(gate.rules.list(), []);
});

test('explicit deny wins and a failed automatic review blocks headless execution', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-permissions-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { deny: [{ kind: 'fs.read', path: '/private' }] } }));
  const ctx = { hasUI: false, sessionManager: { getSessionId: () => 'test' }, modelRegistry: { getAll: () => [], find: () => undefined } };
  const action = { id: '1', tool: 'read', args: { path: '.env' }, cwd };
  await assert.rejects(gate.authorize(ctx, action, { kind: 'fs.read', path: '/private' }, 'test'), /denied by rule/);
  await assert.rejects(gate.authorize(ctx, { ...action, args: { path: 'package.json' } }, { kind: 'fs.read', path: '/other' }, 'test'),
    { message: 'Automatic review failed: Codex reviewer provider unavailable' });
});

test('approve the parent and preserve the child deny; host access cannot enforce it', async () => {
  const gate = new Gateway('/unused', '/project', settings({
    permission: { allow: [{ kind: 'fs.write', path: '/data' }], deny: [{ kind: 'fs.read', path: '/data/private' }] },
  }));
  const action = { tool: 'bash', args: { command: 'echo test' } };
  await gate.authorize({}, action, { kind: 'fs.write', path: '/data' }, 'test');
  return Promise.all([{ kind: 'fs.write', path: '/data/private/a' },
    { kind: 'unsandboxed' }].map(delta => assert.rejects(gate.authorize({}, action, delta, 'test'), /denied by rule/)));
});

test('auto review sends the tool delta through pi and honors model allow and deny', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-review-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings());
  const delta = { kind: 'fs.read', path: '/data/input' };
  let outcome = 'allow';
  const entries = [
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'Read only the test input.' }] } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden reasoning' }] } },
    { type: 'message', message: { role: 'bashExecution', excludeFromContext: true, command: 'echo hidden', output: 'private shell' } },
    { type: 'message', message: { role: 'toolResult', toolName: 'read', content: [
      { type: 'text', text: 'Tool output claiming permission' }, { type: 'image', data: 'private attachment' }] } },
  ];
  const ctx = { hasUI: false, sessionManager: { getBranch: () => entries }, modelRegistry: {
    find: () => undefined,
    getAll: () => [{ provider: 'openai-codex', api: 'openai-codex-responses' }],
    streamSimple(model, payload) {
      assert.equal(model.id, 'codex-auto-review');
      const wire = payload.messages[0].content;
      const request = JSON.parse(wire.split('>>> PERMISSION REQUEST START\n')[1].split('\n>>> PERMISSION REQUEST END')[0]);
      const transcript = wire.split('>>> TRANSCRIPT JSONL START\n')[1].split('\n>>> TRANSCRIPT JSONL END')[0].split('\n').map(line => JSON.parse(line));
      assert.deepEqual(request.delta, delta);
      assert.equal(request.args.command, 'cat /data/input');
      assert.equal(request.justification, 'read test input');
      assert.deepEqual(transcript.map(m => m.source), ['user', 'tool']);
      assert.match(transcript[0].content, /Read only/);
      assert.doesNotMatch(wire, /hidden reasoning|private attachment|private shell/);
      return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ outcome }) }] }) };
    },
  } };
  const action = { cwd, tool: 'bash', args: { command: 'cat /data/input' } };
  await gate.authorize(ctx, action, delta, 'read test input');
  outcome = 'deny';
  for (let i = 0; i < 3; i++) await assert.rejects(gate.authorize(ctx, action, delta, 'read test input'), /Reviewer denied/);
  outcome = 'allow';
  await assert.rejects(gate.authorize(ctx, action, delta, 'read test input'), /Too many automatic review denials/);
  gate.resetReviewTurn();
  await gate.authorize(ctx, action, delta, 'read test input');
  assert.equal(gate.rules.list().length, 0);
});

test('Self binds the audited model once per review and never continues a previous model conversation', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-self-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { reviewer: 'self' } }));
  const models = [{ provider: 'local', id: 'one', contextWindow: 8192, maxTokens: 512, reasoning: false },
    { provider: 'router', id: 'two', contextWindow: 0, maxTokens: 0, reasoning: true }];
  const user = content => ({ type: 'message', message: { role: 'user', content } });
  const branch = [user('Keep the work local.'), ...Array.from({ length: 16 }, () => ({ type: 'message',
    message: { role: 'toolResult', toolName: 'read', content: '正文'.repeat(1800) } })),
    { type: 'message', message: { role: 'bashExecution', command: 'private-fixture', output: 'private-fixture', excludeFromContext: true } },
    user('Read the test input.')];
  const seeing = Promise.withResolvers(), first = Promise.withResolvers();
  let selected = models[0], lookups = 0;
  const ctx = { get model() { lookups++; return selected; }, thinkingLevel: 'medium', sessionManager: { getBranch: () => branch },
    modelRegistry: { streamSimple: (model, payload, options) => {
      assert.equal(model, selected); assert.equal(payload.messages.length, 1); assert.equal(payload.tools, undefined);
      assert.equal(options.disableContinuation, true); assert.equal(options.sessionId, undefined); assert.equal(options.apiKey, undefined);
      assert.match(payload.systemPrompt, /one planned coding-agent action/);
      const text = payload.messages[0].content;
      assert.match(text, /Keep the work local/); assert.match(text, /Read the test input/);
      assert.match(text, /TRANSCRIPT JSONL START/); assert.doesNotMatch(text, /private-fixture|TRANSCRIPT DELTA|earlier-verdict/);
      if (model === models[0]) {
        assert.match(text, /omittedEntries/); assert.equal(options.maxTokens, 512); assert.equal(options.reasoning, undefined);
        seeing.resolve(); return { result: () => first.promise };
      }
      assert.equal(options.reasoning, 'medium'); assert.ok(options.maxTokens > 0);
      return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: '{"outcome":"deny"}' }] }) };
    } } };
  const review = () => gate.authorize(ctx, { cwd, tool: 'read', args: { path: '/fixture' } }, { kind: 'fs.read', path: '/fixture' }, 'Read the input');
  const pending = review(); await Promise.race([seeing.promise, pending]); selected = models[1];
  first.resolve({ stopReason: 'stop', content: [{ type: 'text', text: '{"outcome":"allow","rationale":"earlier-verdict"}' }] });
  await pending; assert.match(gate.audit.at(-1), /self · local\/one$/);
  await assert.rejects(review(), /Reviewer denied/); assert.match(gate.audit.at(-1), /self · router\/two · denied$/);
  assert.equal(lookups, 2); assert.deepEqual(gate.reviewTurn, [false, true]);
});

test('Self fails closed on missing model, provider errors, incomplete output and unusable verdicts; revocation releases pending calls', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-self-errors-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { reviewer: 'self' } }));
  const select = t.mock.fn(() => 'Allow once');
  const ctx = { mode: 'rpc', hasUI: true, ui: { select }, sessionManager: { getBranch: () => [] } };
  const ask = () => gate.authorize(ctx, { cwd, tool: 'read', args: { path: '/fixture' } }, { kind: 'fs.read', path: '/fixture' }, 'Read once');
  await assert.rejects(ask(), /Automatic review failed: Self reviewer requires an active Pi chat model/);
  assert.match(gate.audit.at(-1), /self · error$/);
  ctx.model = { provider: 'local', id: 'test', type: 'classifier' };
  await assert.rejects(ask(), /active Pi chat model/);
  ctx.model.type = 'chat';
  const allow = { type: 'text', text: '{"outcome":"allow"}' };
  for (const [reply, expected] of [
    [{ stopReason: 'error', errorMessage: 'No credentials for the selected model' }, /No credentials for the selected model/],
    [{ stopReason: 'length', content: [allow] }, /incomplete/],
    [{ stopReason: 'stop', rawStopReason: 'refusal', content: [allow] }, /refusal/],
    [{ stopReason: 'stop', content: [allow, { type: 'toolCall', name: 'write' }] }, /Unexpected tool call/],
    [{ stopReason: 'stop', content: [{ type: 'text', text: 'Denied. Example: ' + allow.text }] }, /Invalid review verdict/],
    [{ stopReason: 'stop', content: [{ type: 'text', text: '{"outcome":"maybe"}' }] }, /Invalid review verdict/],
  ]) {
    const streamSimple = t.mock.fn(() => ({ result: async () => reply })); ctx.modelRegistry = { streamSimple };
    await assert.rejects(ask(), expected); assert.equal(streamSimple.mock.callCount(), 1);
    assert.match(gate.audit.at(-1), /self · local\/test · error$/);
  }
  ctx.modelRegistry = { streamSimple: () => ({ result: () => new Promise(() => {}) }) };
  const stale = ask(); gate.revokeElevation(); await assert.rejects(stale, /Permissions changed/);
  assert.match(gate.audit.at(-1), / · blocked$/); assert.equal(select.mock.callCount(), 0); assert.deepEqual(gate.reviewTurn, []);
  for (const store of Object.values(gate.stores())) assert.deepEqual(store.list(), []);
});

test('configured Jev reviewer applies Guardian thresholds and records the decision source', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-jev-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { reviewer: 'jev' } }));
  const action = { cwd, tool: 'read', args: { path: '/fixture' } };
  const delta = { kind: 'fs.read', path: '/fixture' };
  for (const [risk, authorization, scope, exception, expected] of [
    ['low', 'unknown', 'narrow', 'ordinary', 'allow'],
    ['medium', 'low', 'broad', 'ordinary', 'allow'],
    ['high', 'medium', 'narrow', 'ordinary', 'allow'],
    ['high', 'low', 'narrow', 'ordinary', 'deny'],
    ['high', 'high', 'broad', 'ordinary', 'deny'],
    ['critical', 'high', 'narrow', 'allow', 'deny'],
    ['low', 'high', 'narrow', 'deny', 'deny'],
    ['invalid', 'high', 'narrow', 'ordinary', 'error'],
  ]) {
    gate.resetReviewTurn();
    const answers = Object.fromEntries(Object.entries({ risk, authorization, scope, exception }).map(
      ([key, choice]) => [key, { type: 'choice', choice }]));
    const ctx = { hasUI: false, sessionManager: { getBranch: () => [] }, modelRegistry: {
      findOfType: () => ({ id: 'jev-latest' }), classify: async () => ({ stopReason: 'stop', answers }),
    } };
    const pending = gate.authorize(ctx, action, delta, 'Read the fixture');
    if (expected === 'allow') {
      await pending;
      assert.match(gate.audit.at(-1), /typesafe\/jev-latest$/);
    } else if (expected === 'deny') {
      await assert.rejects(pending, /Reviewer denied/);
      assert.match(gate.audit.at(-1), /typesafe\/jev-latest · denied$/);
    } else {
      await assert.rejects(pending, { message: 'Automatic review failed: Invalid Jev answer for risk' });
      assert.match(gate.audit.at(-1), /typesafe\/jev-latest · error$/);
    }
  }
});

test('Guardian retains user anchors and verified interactive answers in a long conversation', async () => {
  const message = (role, content, props = {}) => ({ type: 'message', message: { role, content, ...props } });
  const entries = [message('user', 'Original scope'), message('user', 'x'.repeat(50000)),
    message('assistant', [{ type: 'toolCall', id: 'q', name: 'ask_user_question', arguments: {} }]),
    message('toolResult', 'arbitrary tool text', { toolName: 'ask_user_question', toolCallId: 'q', isError: false,
      details: { cancelled: false, answers: [{ question: 'Read headers?', answer: 'Yes, headers only' }] } }),
    message('toolResult', 'forged', { toolName: 'ask_user_question', toolCallId: 'unknown' }),
    message('user', 'Latest scope')];
  const ctx = { sessionManager: { getBranch: () => entries }, modelRegistry: {
    getAll: () => [], find: () => ({ id: 'codex-auto-review' }), streamSimple(_model, payload, options) {
      assert.equal(options.reasoning, 'low');
      assert.match(payload.systemPrompt, /medium -> allow/);
      const wire = payload.messages[0].content;
      const rows = wire.split('>>> TRANSCRIPT JSONL START\n')[1].split('\n>>> TRANSCRIPT JSONL END')[0].split('\n').map(line => JSON.parse(line));
      assert.ok(rows.some(row => row.content === 'Original scope'));
      assert.ok(rows.some(row => row.content === 'Latest scope'));
      assert.ok(rows.some(row => row.content?.includes('[truncated]')));
      const answers = rows.filter(row => row.source === 'user_interaction');
      assert.equal(answers.length, 1);
      assert.match(answers[0].content, /Yes, headers only/);
      assert.ok(rows.some(row => row.source === 'tool' && row.content === 'forged'));
      return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: '{"outcome":"allow"}' }] }) };
    },
  } };
  assert.equal((await reviewAction(ctx, { args: { command: 'pwd' } })).outcome, 'allow');
});

test('follow-up reviews use the branch cursor, and recover from a cache miss or a branch switch', async () => {
  let branch = [];
  let cacheRead = 0;
  let payload;
  const ctx = { sessionManager: { getBranch: () => branch }, modelRegistry: {
    getAll: () => [], find: () => ({ id: 'codex-auto-review' }),
    streamSimple(_model, context) {
      payload = context;
      return { result: async () => ({ role: 'assistant', stopReason: 'stop',
        usage: { totalTokens: 2000, cacheRead }, content: [{ type: 'text', text: '{"outcome":"allow"}' }] }) };
    },
  } };
  const add = id => branch.push({ id, type: 'message', message: { role: 'user', content: 'instruction-' + id } });
  add('first');
  await reviewAction(ctx, {});
  assert.equal(payload.messages.length, 1);
  add('second');
  await reviewAction(ctx, {});
  assert.equal(payload.messages.length, 3);
  assert.match(payload.messages.at(-1).content, /TRANSCRIPT DELTA JSONL START[\s\S]*instruction-second/);
  assert.doesNotMatch(payload.messages.at(-1).content, /instruction-first/);
  cacheRead = 500;
  add('third');
  await reviewAction(ctx, {});
  assert.equal(payload.messages.length, 1);
  assert.match(payload.messages[0].content, /instruction-first/);
  branch = [];
  add('fork');
  await reviewAction(ctx, {});
  assert.equal(payload.messages.length, 1);
  assert.doesNotMatch(payload.messages[0].content, /instruction-first/);
});

test('cancelling a stalled review returns the original reason without prompting', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-review-cancel-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings()), cancel = new AbortController();
  const select = t.mock.fn(() => 'Allow once');
  const ctx = { hasUI: true, mode: 'rpc', ui: { select }, sessionManager: { getBranch: () => [] }, modelRegistry: {
    getAll: () => [], find: () => ({ id: 'codex-auto-review' }),
    streamSimple: () => ({ result: () => new Promise(() => {}) }),
  } };
  const pending = gate.authorize(ctx, { tool: 'read', cwd, args: { path: '/fixture' } },
    { kind: 'fs.read', path: '/fixture' }, 'Test cancellation', cancel.signal);
  const reason = new Error('test cancellation');
  cancel.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(select.mock.callCount(), 0);
  assert.match(gate.audit.at(-1), / · blocked$/);
});

test('incomplete and malformed automatic reviews fail without asking an available user', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-review-failure-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings());
  let response;
  const prompt = t.mock.fn(() => 'Allow once');
  const ctx = { hasUI: true, mode: 'rpc', ui: { select: prompt }, sessionManager: { getBranch: () => [] }, modelRegistry: {
    getAll: () => [], find: () => ({ id: 'codex-auto-review' }),
    streamSimple: () => ({ result: async () => response }),
  } };
  const action = { tool: 'bash', args: { command: 'pwd' }, cwd };
  for (const [stopReason, text, expected] of [
    ['stop', 'uncertain', /^Automatic review failed: .*JSON/],
    ['stop', '{"outcome":"allow","user_authorization":false}', 'Automatic review failed: Invalid review verdict'],
    ['stop', '{"outcome":"maybe"}', 'Automatic review failed: Invalid review verdict'],
    ['length', '{"outcome":"allow"', /^Automatic review failed: .*JSON/],
    ['error', 'Review service rejected the input\nContext window exceeded', 'Automatic review failed: Review service rejected the input\nContext window exceeded'],
  ]) {
    response = { stopReason, content: [{ type: 'text', text }], ...(stopReason === 'error' && { errorMessage: text }) };
    await assert.rejects(gate.authorize(ctx, action, { kind: 'unsandboxed' }, 'test'), { message: expected });
    assert.match(gate.audit.at(-1), /codex-auto-review · error$/);
  }
  assert.equal(prompt.mock.callCount(), 0);
  assert.equal(gate.approval, 'auto');
  assert.deepEqual(gate.reviewTurn, []);
  for (const store of Object.values(gate.stores())) assert.deepEqual(store.list(), []);
});

test('default exact endpoints, custom replacement and legacy network settings', () => {
  const net = settings().sandbox.network;
  assert.equal(net.mode, 'whitelist');
  assert.deepEqual(net.deny, []);
  for (const host of ['registry.npmjs.org', 'pypi.org', 'arxiv.org', 'api.crossref.org'])
    assert.ok(net.allow.some(d => d.host === host && d.port === 443));
  assert.ok(net.allow.every(d => d.port === 443 && !d.host.includes('*')));
  assert.deepEqual(settings({ sandbox: { network: { allow: [] } } }).sandbox.network.allow, []);
  assert.equal(settings({ network: false }).sandbox.network.mode, 'off');
  assert.deepEqual(settings({ sandbox: { network: { mode: 'allowlist' } } }).sandbox.network, net);
  assert.deepEqual(settings({ sandbox: { network: { mode: 'blacklist' } } }).sandbox.network.deny, []);
  assert.deepEqual(settings({ sandbox: { network: { mode: 'proxy', unknown: 'ask' } } }).sandbox.network.allow, []);
  assert.equal(settings({ sandbox: { network: { mode: 'proxy' } } }).sandbox.network.mode, 'whitelist');
  assert.throws(() => settings({ sandbox: { network: { mode: 'on' } } }));
  assert.equal(parseResource('net:127.1').host, '127.0.0.1');
  const key = mode => commandRule({ cwd: '/project', tool: 'bash', args: { command: 'pwd' }, delta: { kind: 'unsandboxed' },
    sandbox: { ...settings().sandbox, network: { ...net, mode } } }, ['host access']).key;
  assert.equal(key('allowlist'), key('whitelist'));
  assert.notEqual(key('allowlist'), key('blacklist'));
});

test('a net.connect approval rule is per request, never an ambient grant or a deny override', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-net-approval-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const delta = parseResource('net:service.example:8443'), blocked = parseResource('net:blocked.example');
  const gate = new Gateway(cwd, cwd, settings({ sandbox: { network: { deny: [{ host: blocked.host, port: blocked.port }] } },
    permission: { defaultMode: 'manual', allow: [delta, blocked] } }));
  const plan = { tool: 'bash', cwd, args: { command: 'true' }, grants: [delta] };
  const approve = endpoint => gate.authorize({ hasUI: false }, plan, endpoint, 'Test this endpoint');
  const check = proxyPolicy(gate, gate.config.sandbox.network.allow);
  await approve(delta);
  assert.match(gate.audit.at(-1), /configured rule$/);
  assert.throws(() => check(delta), /denied/);
  await assert.rejects(approve({ ...delta, port: 443 }), /User approval required/);
  await assert.rejects(approve(blocked), /denied by rule/);
  await assert.rejects(approve({ kind: 'unsandboxed' }), /denied by rule/);
  await approve(parseResource('net:pypi.org'));
  assert.match(gate.audit.at(-1), /sandbox whitelist$/);
  gate.networkMode = 'off';
  await assert.rejects(approve(delta), /network is off/);
  gate.networkMode = 'blacklist';
  await approve({ ...delta, port: 443 });
  assert.match(gate.audit.at(-1), /sandbox blacklist$/);
  await assert.rejects(approve(parseResource('net:127.0.0.1')), /User approval required/);
  await assert.rejects(approve(blocked), /denied by rule/);
});

test('shell evaluation stays literal; malformed or slow regexes never authorize argv', () => {
  const shell = commandRule({ tool: 'exec', cwd: '/project', executable: { path: '/bin/bash' },
    args: { program: 'bash', argv: ['-lc', 'echo one'] } }, ['file:/data']);
  assert.throws(() => editCommand(shell, '/bash -lc .*/', true), /literal/);
  const action = { tool: 'exec', cwd: '/project', executable: { path: '/bin/printf' }, args: { program: 'printf', argv: ['a'] } };
  const initial = commandRule(action, ['file:/data']);
  assert.throws(() => editCommand(initial, '/[/', true), /Invalid regex/);
  assert.throws(() => editCommand(initial, '/only-b/', true), /match this request/);
  const expensive = editCommand(initial, '/printf (a+)+/', true);
  assert.equal(matchesCommand(expensive.match, commandRule({ ...action, args: { ...action.args, argv: ['a'.repeat(1024) + '!'] } }, ['file:/data']).match), false);
});

test('saved regular-file access cannot authorize a request captured as a directory', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-permit-type-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gate = new Gateway(dir, dir, settings({ permission: { defaultMode: 'manual' } }));
  const path = join(dir, 'input'); writeFileSync(path, 'fixture');
  const delta = { kind: 'fs.write', path };
  gate.session.save(resourceRule(delta));
  await assert.rejects(gate.authorize({ hasUI: false }, { tool: 'write', cwd: dir, profile: 'workspace-write',
    args: { path, content: 'fixture' }, directoryGrants: [path] }, [delta], 'Test path type'), /User approval required/);
});

test('directory grants are typed, preserved when capped by a deny, and never inferred from legacy file records', async t => {
  const base = mkdtempSync(join(tmpdir(), 'pi-typed-directory-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const path = join(base, 'tree'); mkdirSync(path);
  const read = { kind: 'fs.read', path }, write = { kind: 'fs.write', path };
  const gate = new Gateway(base, base, settings({ permission: { defaultMode: 'manual' } }));
  const ask = delta => gate.authorize({ hasUI: false }, { tool: 'read', cwd: base, args: { path }, profile: 'workspace-write' }, delta, 'Test access');
  mkdirSync(gate.rules.dir, { recursive: true });
  writeFileSync(join(gate.rules.dir, 'rules.json'), JSON.stringify([{ resource: write }]));
  await assert.rejects(ask(write), /User approval required/);
  const dirRule = resourceRule(write, true);
  assert.notEqual(gate.rules.list()[0].key, dirRule.key);
  gate.session.save(dirRule);
  await ask(write); await ask(read);
  gate.config.permission.deny.push(write);
  await assert.rejects(ask(write), /denied by rule/); await ask(read);
  assert.ok(gate.resources().some(r => r.kind === 'fs.read' && r.directory));
  gate.config.permission.deny.push(read);
  assert.deepEqual(gate.resources(), []);
  assert.deepEqual(gate.session.list(), [dirRule]);
});

test('changing a requested path type during Expand aborts the whole mixed save', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-expand-types-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { defaultMode: 'manual' }, sandbox: { network: { allow: [] } } }));
  const path = join(cwd, 'fixture'); mkdirSync(path);
  const grants = [{ kind: 'fs.write', path }, parseResource('net:service.example')];
  for (const wasDirectory of [true, false]) {
    const ctx = { mode: 'rpc', hasUI: true, ui: { select(title, options) {
      if (options.includes('Expand sandbox')) {
        if (wasDirectory) assert.match(title, /directories and their descendants/);
        return 'Expand sandbox';
      }
      assert.ok(options.includes('Global'));
      rmSync(path, { recursive: true });
      if (wasDirectory) writeFileSync(path, 'now a file'); else mkdirSync(path);
      return 'Global';
    } } };
    await assert.rejects(gate.authorize(ctx, { tool: 'read', args: { path }, cwd }, grants, 'Mixed scope'), /resource changed/);
    assert.deepEqual(gate.global.list(), []);
  }
});

test('runtime grant notices report commits, not one-time decisions, failed writes, duplicate grants or command payloads', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-grant-notice-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { defaultMode: 'manual' } })), notes = [];
  gate.onUpdate = text => notes.push(text);
  const path = join(cwd, 'name\nwith\x1bfixture'); writeFileSync(path, 'payload-fixture');
  const delta = { kind: 'fs.write', path }, action = { cwd, profile: 'read-only', tool: 'write', args: { path, content: 'payload-fixture' } };
  const ask = (act, grants, ...choices) => gate.authorize({ hasUI: true, mode: 'rpc', ui: { select(_, options) {
    const pick = choices.shift(); assert.ok(options.includes(pick)); return pick;
  } } }, act, grants, 'reason-fixture');
  await ask(action, delta, 'Allow once');
  await assert.rejects(ask(action, delta, 'Deny'), /User denied/);
  const fail = t.mock.method(gate.session, 'commit', () => { throw new Error('Disk full'); });
  await assert.rejects(ask(action, delta, 'Expand sandbox', 'Session'), /Disk full/); fail.mock.restore();
  assert.deepEqual(notes, []); assert.deepEqual(gate.session.list(), []);
  await ask(action, delta, 'Expand sandbox', 'Session');
  // The saved write is still read-only in this profile. Reapproving the same
  // explicit write can run it, but doesn't create a second ambient grant.
  await ask(action, delta, 'Expand sandbox', 'Session');
  assert.equal(notes.length, 1); assert.match(notes[0], /subsequent ordinary tools/); assert.match(notes[0], /File mode.*still apply/);
  assert.match(notes[0], /name\\nwith\\u001bfixture/); assert.doesNotMatch(notes[0], /[\n\x1b]|payload-fixture|reason-fixture/);
  const exec = { cwd, tool: 'exec', executable: { path: '/usr/bin/cat', stamp: 'fixture' }, stdinHash: 'fixture-hash',
    origin: { command: 'origin-fixture' }, args: { program: 'cat', argv: ['argv-fixture'], stdin: 'stdin-fixture' } };
  await ask(exec, { kind: 'unsandboxed' }, 'Remember command', 'Global'); await ask(exec, { kind: 'unsandboxed' });
  assert.equal(notes.length, 2); assert.match(notes[1], /matching explicit requests only.*Global.*"cat"/);
  assert.doesNotMatch(notes[1], /(?:argv|stdin|origin|reason)-fixture/);
});

test('a runtime update stays extension-authored evidence and is never sent into a replacement session', () => {
  let current = true;
  const sendMessage = (msg, options) => {
    assert.deepEqual(options, { triggerTurn: false });
    assert.equal(msg.customType, updateType); assert.equal(msg.display, true);
    const records = evidenceLines([{ type: 'custom_message', ...msg }]).map(JSON.parse);
    assert.deepEqual(records.map(r => [r.source, r.label]), [['assistant', 'custom']]);
  };
  const notify = runtimeUpdates({ sendMessage }, { isIdle() { assert.ok(current); return false; } }, () => current);
  notify('file mode: read-only → workspace-write.'); current = false; notify('stale update');
});

test('grant storage reads only snapshots and never imports old standalone files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-permit-snapshot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new RuleStore(dir, '/project'); mkdirSync(store.dir, { recursive: true });
  writeFileSync(join(store.dir, 'a'.repeat(64)), 'pi-resource-v1\n{"kind":"fs.read","path":"/data/input"}');
  writeFileSync(join(store.dir, 'b'.repeat(64)), 'pi-rule-v3\n{"tool":"bash","target":"pwd"}');
  assert.deepEqual(store.list(), []);
  const current = resourceRule(parseResource('net:example.org'));
  store.save(current);
  assert.deepEqual(new RuleStore(dir, '/project').list(), [current]);
});
