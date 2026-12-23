// Real Pi subprocesses, extension UI over JSONL and real bwrap children. Only
// the model is scripted: a loopback SSE fixture emits fixed tool calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getPackageDir } from '@earendil-works/pi-coding-agent';

const cli = realpathSync(process.env.PI_TEST_CLI || join(getPackageDir(), 'dist/bundle/cli.js'));
const flags = ['--offline', '--no-session', '--no-approve', '--no-context-files', '--no-extensions', '--no-skills', '--no-themes', '--no-prompt-templates', '--model', 'edge/fixture'];
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";

function completion(res, delta, finish, model = 'fixture') {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const [part, reason] of [[{ role: 'assistant', ...delta }, null], [{}, finish]]) {
    res.write('data: ' + JSON.stringify({ id: 'chatcmpl-fixture', model, object: 'chat.completion.chunk', created: 1,
      choices: [{ index: 0, delta: part, finish_reason: reason }] }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
}

const declarationPrompt = 'Check the declaration fixture.', taskPrompt = 'Run the local fixture.';
const updateType = 'pi-security:update';
const wireText = m => typeof m.content === 'string' ? m.content : m.content.map(b => b.text).join('');
async function runPi(extension, home, agentDir, cwd, dialogs, { modes, tool = 'bash', initialCommand, switchTo, companion, changeDuringDialog, calls = 1 } = {}) {
  const tools = modes ? 'bash,read,write,edit,ls,grep,find' : tool;
  const child = spawn(process.execPath, [cli, ...flags, '-e', extension, ...(companion ? ['-e', companion] : []), '--tools', tools, '--mode', 'rpc'], { cwd,
    env: { HOME: home, PATH: [dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':'), LANG: 'C.UTF-8',
      PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(child, 'close'), results = [], seen = [], messages = [];
  let stderr = '', settled = false;
  child.stderr.on('data', b => { stderr = (stderr + b).slice(-4096); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 25000);
  const send = msg => child.stdin.write(JSON.stringify(msg) + '\n');
  const lines = createInterface({ input: child.stdout });
  try {
    const turn = () => send({ id: 'turn', type: 'prompt', message: modes ? declarationPrompt : taskPrompt });
    if (initialCommand) send({ id: 'mode', type: 'prompt', message: initialCommand });
    else turn();
    let switched = false, held;
    for await (const line of lines) {
      const e = JSON.parse(line);
      if (e.type === 'response' && e.id === 'turn') assert.equal(e.success, true, e.error);
      if (e.type === 'response' && e.id === 'mode') { assert.ok(e.success, e.error); assert.equal(e.data.disposition, 'handled'); turn(); }
      if (e.type === 'extension_ui_request' && ['select', 'editor', 'confirm', 'input'].includes(e.method)) {
        seen.push(e);
        assert.ok(dialogs.length, 'Unexpected dialog: ' + e.title);
        const next = dialogs.shift();
        const value = typeof next === 'function' ? next(e) : next;
        if (e.method === 'select') assert.ok(e.options.includes(value), 'Missing option: ' + value);
        const answer = { id: e.id, type: 'extension_ui_response', value };
        if (changeDuringDialog) {
          held = answer; send({ id: 'during', type: 'prompt', message: changeDuringDialog }); changeDuringDialog = undefined;
        } else send(answer);
      }
      if (e.type === 'response' && e.id === 'switch') { assert.ok(e.success, e.error); turn(); }
      if (e.type === 'response' && e.id === 'during') { assert.ok(e.success, e.error); assert.equal(e.data.disposition, 'handled'); send(held); }
      if (e.type === 'message_end') messages.push(e.message);
      if (e.type === 'tool_execution_end') results.push(e);
      if (e.type === 'agent_settled') {
        if (modes?.length) send({ id: 'mode', type: 'prompt', message: '/permissions ' + modes.shift() });
        else if (switchTo && !switched) { switched = true; send({ id: 'switch', type: 'set_model', ...switchTo }); }
        else { settled = true; child.stdin.end(); }
      }
    }
    const [code, signal] = await closed;
    assert.equal(code, 0, 'Pi terminated (' + signal + '): ' + stderr);
    assert.ok(settled, 'Pi did not settle'); assert.deepEqual(dialogs, []);
    if (modes) { assert.equal(results.length, 0); return { messages }; }
    assert.equal(results.length, switchTo ? 2 : calls, 'Unexpected number of model-issued tool calls: ' + stderr);
    const turns = results.map(e => {
      assert.equal(e.toolName, tool);
      return { text: e.result.content.map(c => c.text).join(''), failed: e.isError };
    });
    return { ...turns[0], turns, seen, messages };
  } finally {
    clearTimeout(timer); lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

for (const mode of ['regular', 'fullscreen']) {
  test(`Pi ${mode} updates settings in place without clearing the terminal or cycling its prompt`, async () => {
    await promisify(execFile)('/usr/bin/python3', [fileURLToPath(new URL('./fixtures/tui-updates.py', import.meta.url)), process.execPath, cli, mode]);
  });
}

test('Pi CLI to broker, with an isolated agent directory and a loopback-only model', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-cli-broker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [home, parent, child, project, other] = ['home', 'parent', 'child', 'project', 'other'].map(name => join(root, name));
  for (const dir of [home, parent, child, project, other]) mkdirSync(dir, { mode: 0o700 });
  // Use only the shipped extension, not the checkout's devDependencies. Peer
  // modules and the read-only Pi runtime must come from the CLI under test.
  const pkg = join(root, 'plugin');
  cpSync(fileURLToPath(new URL('../src', import.meta.url)), join(pkg, 'src'), { recursive: true });
  cpSync(fileURLToPath(new URL('../package.json', import.meta.url)), join(pkg, 'package.json'));
  const extension = join(pkg, 'src/extension.js');
  let toolCall, childRequests = 0;
  const toolReplies = [], declarations = [], actorRequests = [], jevRequests = [], selfRequests = [];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (req.url === '/v1/systemone' && body.model === 'jev-latest' && req.headers.authorization === 'Bearer fake-jev') {
        jevRequests.push(body);
        // Synthetic byte limit between one and four copies of the Guardian policy.
        if (Buffer.byteLength(JSON.stringify(body)) > 32000) return res.writeHead(400).end('{"error":"max_tokens_exceeded"}');
        const values = { risk: 'low', authorization: 'unknown', scope: 'narrow',
          exception: body.state.action.operation === 'save_command_grant' ? 'ordinary' : 'deny' };
        return res.end(JSON.stringify({ answers: Object.fromEntries(Object.entries(values).map(([id, choice]) =>
          [id, { type: 'choice', choice, probabilities: { [choice]: 1 }, confidence: 1 }])) }));
      }
      if (req.url !== '/v1/chat/completions' || !['fixture', 'next'].includes(body.model) || !body.stream) throw new Error('Not the fixture API');
      if (req.headers.authorization === 'Bearer fake-child') {
        childRequests++; return completion(res, { content: 'child-fixture-reply' }, 'stop');
      }
      const key = body.model === 'next' ? 'fake-next' : 'fake-parent';
      if (req.headers.authorization !== 'Bearer ' + key) throw new Error('Expected selected provider credentials');
      if (body.messages.some(m => ['system', 'developer'].includes(m.role) && JSON.stringify(m.content).includes('read-only automatic permission reviewer'))) {
        selfRequests.push(body);
        const verdict = body.model === 'next' ? { outcome: 'allow' } : { outcome: 'deny', rationale: 'Synthetic first-model denial.' };
        return completion(res, { content: JSON.stringify(verdict) }, 'stop', body.model);
      }
      actorRequests.push(body.messages);
      if (body.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(declarationPrompt))) {
        declarations.push({ tools: body.tools, system: body.messages.filter(m => m.role === 'system' || m.role === 'developer') });
        return completion(res, { content: 'checked' }, 'stop');
      }
      // Pi projects custom notices to user-role text, not a new fixture task.
      const lastTask = body.messages.findLastIndex(m => m.role === 'user' && JSON.stringify(m.content).includes(taskPrompt));
      const reply = body.messages.slice(lastTask + 1).findLast(m => m.role === 'tool');
      if (reply) { toolReplies.push(reply.content); return completion(res, { content: 'turn complete' }, 'stop', body.model); }
      completion(res, { tool_calls: [toolCall].flat().map((fn, index) => ({ id: `call_${body.model}_${index}`, index,
        type: 'function', function: fn })) }, 'tool_calls', body.model);
    } catch (error) { res.writeHead(400).end(error.message); }
  });
  server.listen(0, '127.0.0.1');
  try { await once(server, 'listening'); } catch (error) {
    if (process.env.REQUIRE_PROXY !== '1' && ['EPERM', 'EACCES'].includes(error.code)) return t.skip(error.code);
    throw error;
  }
  t.after(() => { server.closeAllConnections(); server.close(); });
  const endpoint = '127.0.0.1:' + server.address().port;
  for (const [dir, key] of [[parent, 'fake-parent'], [child, 'fake-child']]) {
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ edge: { type: 'api_key', key } }), { mode: 0o600 });
    writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { edge: { api: 'openai-completions',
      baseUrl: 'http://' + endpoint + '/v1', models: [{ id: 'fixture', contextWindow: 32768, maxTokens: 1024 }] } } }));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false },
      'pi-sandbox-permissions': { permission: { defaultMode: 'manual' }, sandbox: { allowUnsandboxedCommands: false,
        filesystem: { readBase: 'minimal', writableTemp: false }, network: { mode: 'whitelist', allow: [] } } } }));
  }
  const run = async (cwd, tool, args, answers = [], agentDir = parent) => {
    const before = toolReplies.length;
    toolCall = { name: tool, arguments: JSON.stringify(args) };
    const r = await runPi(extension, home, agentDir, cwd, answers, { tool });
    assert.equal(toolReplies.length, before + 1, 'The tool result must reach the model on a second request');
    return r;
  };
  const bash = (cwd, command, answers, agentDir) => run(cwd, 'bash', { command, timeout: 16 }, answers, agentDir);

  await t.test('one Pi process sends identical tool declarations and system prefix across approval changes', async () => {
    const start = actorRequests.length;
    const { messages } = await runPi(extension, home, parent, project, [], { modes: ['deny', 'auto', 'manual'] });
    const updates = messages.filter(m => m.customType === updateType);
    assert.deepEqual(updates.map(m => [m.role, m.display, m.content]), [
      ['custom', false, 'Permission update: approval: manual → deny.'], ['custom', false, 'Permission update: approval: deny → auto.'],
      ['custom', false, 'Permission update: approval: auto → manual.'],
    ]);
    assert.deepEqual(actorRequests.slice(start).map(w => w.filter(m => JSON.stringify(m.content).includes('Permission update:')).length), [0, 1, 2, 3]);
    assert.equal(declarations.length, 4);
    const { tools, system } = declarations[0];
    assert.ok(system.length); assert.deepEqual(tools.map(t => t.function.name).sort(), ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);
    const params = tools.find(t => t.function.name === 'read').function.parameters.properties;
    assert.ok(params.additional_permissions); assert.equal(params.sandbox_permissions, undefined, 'The configured host ceiling is still reflected at startup');
    assert.match(tools.find(t => t.function.name === 'bash').function.description, /permit .* -p RULE/);
    for (const wire of declarations.slice(1)) assert.deepEqual(wire, declarations[0]);
  });

  await t.test('one committed Expand follows the full tool batch and reaches its natural continuation, even when the tool fails', async () => {
    const dir = join(root, 'updates'), folder = join(root, 'shared-fixture');
    cpSync(parent, dir, { recursive: true }); mkdirSync(folder);
    const path = join(folder, 'not-created'), reason = 'private-reason-fixture';
    toolCall = [
      { name: 'read', arguments: JSON.stringify({ path, additional_permissions: [
        { kind: 'fs.read', path: folder }, { kind: 'net.connect', host: 'fixture.invalid', port: 443 }], justification: reason }) },
      { name: 'read', arguments: JSON.stringify({ path, additional_permissions: [{ kind: 'fs.read', path: folder }] }) }, // no justification
    ];
    const start = actorRequests.length;
    const { messages, turns } = await runPi(extension, home, dir, project, ['Expand sandbox', 'Project'], { tool: 'read', calls: 2 });
    assert.deepEqual(turns.map(t => t.failed), [true, true]);
    for (const t of turns) assert.doesNotMatch(t.text, /Permission update/);
    const notes = messages.filter(m => m.customType === updateType); assert.equal(notes.length, 1);
    const [note] = notes;
    assert.equal(note.display, true); assert.match(note.content, /Added sandbox access \[Project\] for subsequent ordinary tools/);
    assert.ok(note.content.includes('@file:' + folder)); assert.match(note.content, /directory and descendants/);
    assert.match(note.content, /net:fixture\.invalid:443/); assert.doesNotMatch(note.content, /private-reason-fixture|not-created/);
    assert.deepEqual(messages.filter(m => m.role !== 'system').map(m => m.role), ['user', 'assistant', 'toolResult', 'toolResult', 'custom', 'assistant']);
    const requests = actorRequests.slice(start); assert.equal(requests.length, 2, 'Only the normal tool-result continuation');
    assert.deepEqual(requests[1].slice(-3).map(m => m.role), ['tool', 'tool', 'user']);
    assert.equal(wireText(requests[1].at(-1)), note.content);
    const [scope] = readdirSync(join(dir, 'sandbox-permissions'));
    const stored = JSON.parse(readFileSync(join(dir, 'sandbox-permissions', scope, 'rules.json')));
    assert.equal(stored.length, 2); assert.ok(stored.some(r => r.directory && r.resource.path === folder));
  });

  await t.test('Remember command leaves a successful native result intact; using that grant does not emit another update', async () => {
    const dir = join(root, 'remember-update'), path = join(root, 'receipt');
    cpSync(parent, dir, { recursive: true }); writeFileSync(path, 'fixture receipt');
    const config = JSON.parse(readFileSync(join(dir, 'settings.json')));
    config['pi-sandbox-permissions'].sandbox.allowUnsandboxedCommands = true;
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(config));
    const args = { path, sandbox_permissions: 'require_escalated', justification: 'Synthetic read of the receipt' };
    for (const first of [true, false]) {
      const r = await run(project, 'read', args, first ? ['Remember command', 'Project'] : [], dir);
      assert.equal(r.failed, false); assert.equal(r.text, 'fixture receipt');
      const updates = r.messages.filter(m => m.customType === updateType); assert.equal(updates.length, Number(first));
      if (first) {
        assert.match(updates[0].content, /command grant for matching explicit requests only \[Project\].*"read".*host access/);
        assert.doesNotMatch(updates[0].content, /receipt/);
        assert.equal(wireText(actorRequests.at(-1).at(-1)), updates[0].content);
      }
    }
  });

  await t.test('a manual mode change during a terminating tool is recorded after its result with no follow-up model call', async () => {
    const companion = join(pkg, 'finish.js');
    writeFileSync(companion, `import { Type } from 'typebox';
      export default function (pi) { pi.registerTool({ name: 'finish_fixture', label: 'Finish', description: 'Finish the fixture.',
        parameters: Type.Object({}), async execute(_id, _args, _signal, _update, ctx) {
          await ctx.ui.select('Release the last tool', ['Finish']);
          return {content: [{type: 'text', text: 'finished'}], details: {}, terminate: true};
        } }); }`);
    const start = actorRequests.length;
    toolCall = { name: 'finish_fixture', arguments: '{}' };
    const r = await runPi(extension, home, parent, project, ['Finish'], { tool: 'finish_fixture', companion, changeDuringDialog: '/sandbox off' });
    assert.equal(r.text, 'finished'); assert.equal(r.failed, false);
    assert.deepEqual(r.messages.filter(m => m.role !== 'system').map(m => m.role), ['user', 'assistant', 'toolResult', 'custom']);
    assert.equal(r.messages.at(-1).customType, updateType); assert.equal(r.messages.at(-1).display, true);
    assert.match(r.messages.at(-1).content, /network: whitelist → off/);
    assert.equal(actorRequests.length - start, 1, 'The notice must not wake the model back up');
  });

  await t.test('an oversized auto review returns a tool error to the model without an RPC prompt or a write', async st => {
    const auto = join(root, 'auto'), target = join(root, 'review-target');
    mkdirSync(auto); writeFileSync(target, 'unchanged');
    cpSync(join(parent, 'auth.json'), join(auto, 'auth.json'));
    const config = JSON.parse(readFileSync(join(parent, 'settings.json'), 'utf8'));
    config['pi-sandbox-permissions'].permission.defaultMode = 'auto';
    writeFileSync(join(auto, 'settings.json'), JSON.stringify(config));
    const models = JSON.parse(readFileSync(join(parent, 'models.json'), 'utf8'));
    models.providers['openai-codex'] = { ...models.providers.edge, apiKey: 'fake-reviewer',
      models: [{ id: 'codex-auto-review', contextWindow: 32768, maxTokens: 1024 }] };
    writeFileSync(join(auto, 'models.json'), JSON.stringify(models));
    const unchanged = result => {
      assert.equal(result.failed, true); assert.deepEqual(result.seen, []);
      const reason = /Automatic review failed: Review request exceeds the model context window/;
      assert.match(result.text, reason); assert.match(JSON.stringify(toolReplies.at(-1)), reason);
      assert.equal(readFileSync(target, 'utf8'), 'unchanged');
    };
    await st.test('native write', async () => {
      unchanged(await run(project, 'write', { path: target, content: 'x'.repeat(60000),
        additional_permissions: [{ kind: 'fs.write', path: target }], justification: 'Write the local fixture' }, [], auto));
    });
    await st.test('broker child', async () => {
      // Valid broker stdin (under 64 KiB), too large for the reviewer's context plus output reserve.
      const command = "printf '%60000s' '' | " + ['permit', 'file:' + target, '--', 'tee', target].map(quote).join(' ');
      unchanged(await bash(project, command, [], auto));
    });
  });

  await t.test('Pi returns a Jev verdict rather than a size error on a short action', async () => {
    const dir = join(root, 'auto-jev'), target = join(root, 'jev-target');
    cpSync(parent, dir, { recursive: true }); writeFileSync(target, 'unchanged');
    const config = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
    config['pi-sandbox-permissions'].permission = { defaultMode: 'auto', reviewer: 'jev' };
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(config));
    const models = JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8'));
    models.providers.typesafe = { baseUrl: 'http://' + endpoint + '/v1', apiKey: 'fake-jev' };
    writeFileSync(join(dir, 'models.json'), JSON.stringify(models));
    const result = await run(project, 'write', { path: target, content: 'test', justification: 'Update the local sample.',
      additional_permissions: [{ kind: 'fs.write', path: target }] }, [], dir);
    assert.equal(result.failed, true); assert.deepEqual(result.seen, []); assert.equal(jevRequests.length, 1);
    assert.match(result.text, /Reviewer denied: A specific Guardian deny rule applies/);
    assert.match(JSON.stringify(toolReplies.at(-1)), /Reviewer denied/);
    assert.equal(readFileSync(target, 'utf8'), 'unchanged');
  });

  await t.test('Self follows a model and provider switch in one Pi process using only the actor credentials', async () => {
    const dir = join(root, 'self'), path = join(root, 'self-receipt.txt');
    cpSync(parent, dir, { recursive: true }); writeFileSync(path, 'self-review-receipt');
    const json = file => JSON.parse(readFileSync(join(dir, file), 'utf8'));
    const put = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value));
    const config = json('settings.json');
    config['pi-sandbox-permissions'].permission.defaultMode = 'auto';
    // Exercise an actual native reader on a disposable file. Only this isolated
    // test instance allows a host-profile request; the real settings are untouched.
    config['pi-sandbox-permissions'].sandbox.allowUnsandboxedCommands = true;
    put('settings.json', config);
    const models = json('models.json');
    models.providers.second = { ...models.providers.edge, models: [{ id: 'next', contextWindow: 8192, maxTokens: 1024 }] };
    put('models.json', models);
    const auth = { ...json('auth.json'), second: { type: 'api_key', key: 'fake-next' } }; put('auth.json', auth);
    toolCall = { name: 'read', arguments: JSON.stringify({ path, sandbox_permissions: 'require_escalated', justification: 'Read the synthetic receipt.' }) };
    const before = toolReplies.length;
    const { turns, seen } = await runPi(extension, home, dir, project, [], { tool: 'read', initialCommand: '/permissions reviewer self',
      switchTo: { provider: 'second', modelId: 'next' } });
    assert.deepEqual(seen, []); assert.deepEqual(turns.map(t => t.failed), [true, false]);
    assert.match(turns[0].text, /Reviewer denied: Synthetic first-model denial/); assert.match(turns[1].text, /self-review-receipt/);
    assert.equal(toolReplies.length, before + 2); assert.match(JSON.stringify(toolReplies.at(-1)), /self-review-receipt/);
    assert.deepEqual(selfRequests.map(b => b.model), ['fixture', 'next']);
    for (const b of selfRequests) {
      assert.ok(!b.tools?.length); assert.equal(b.messages.filter(m => m.role === 'user').length, 1);
      assert.ok(!b.messages.some(m => m.role === 'assistant' || m.role === 'tool'));
      assert.match(JSON.stringify(b.messages), /PERMISSION REQUEST START/);
    }
    assert.deepEqual(json('settings.json')['pi-sandbox-permissions'].permission, { defaultMode: 'auto', reviewer: 'self' });
    assert.deepEqual(json('auth.json'), auth);
  });

  await t.test('a model-requested permit -p receives a dedicated Session review, no extra run or second notice', async () => {
    const dir = join(root, 'proposal'), file = join(root, 'tickets-fixture');
    cpSync(parent, dir, { recursive: true }); writeFileSync(file, 'T-42\n');
    const config = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
    config['pi-sandbox-permissions'].permission = { defaultMode: 'auto', reviewer: 'jev' };
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(config));
    const models = JSON.parse(readFileSync(join(dir, 'models.json'), 'utf8'));
    models.providers.typesafe = { baseUrl: 'http://' + endpoint + '/v1', apiKey: 'fake-jev' };
    writeFileSync(join(dir, 'models.json'), JSON.stringify(models));
    const request = `permit @file:${file}`, rule = `/grep -F -- T-[0-9]+ ${file}/`;
    const before = jevRequests.length;
    const result = await bash(project, `${request} -p ${quote(rule)} && ! test -r ${file} && ${request} -- grep -F -- T-42 ${file}`, [], dir);
    assert.equal(result.failed, false, result.text);
    assert.equal(result.text, 'Command grant approved [Session]. No command ran.\nT-42\n');
    assert.equal(jevRequests.length, before + 1);
    const { policy, action } = jevRequests.at(-1).state;
    assert.match(policy, /Reusable command grant review/); assert.equal(action.command, rule); assert.equal(action.scope, 'Session');
    const notices = result.messages.filter(m => m.customType === updateType);
    assert.equal(notices.length, 1); assert.match(notices[0].content, /command grant .*\[Session\]/);
    assert.doesNotMatch(notices[0].content, /T-42|T-\[/);
    const fresh = await bash(project, `${request} -- grep -F -- T-42 ${file}`, [], dir);
    assert.equal(fresh.failed, true); assert.match(fresh.text, /Reviewer denied/); // --no-session is memory-only
    assert.equal(jevRequests.length, before + 2);
  });

  await t.test('a project regex learned over real RPC survives restart, but not a changed argument or workspace', async () => {
    const file = join(root, 'tickets'); writeFileSync(file, '--ticket-41\n--ticket-42\n');
    const grep = arg => ['permit', '@file:' + file, '--', 'grep', '-F', '--', arg, file].map(quote).join(' ');
    const saved = await bash(project, grep('--ticket-41'), ['Remember command', 'Edit command match…', dialog => {
      assert.equal(dialog.method, 'editor');
      assert.equal(dialog.prefill, `grep -F -- --ticket-41 ${file}`);
      return `/grep -F -- --ticket-[0-9]{2} ${file}/`;
    }, 'Project']);
    assert.equal(saved.failed, false, saved.text); assert.equal(saved.text, '--ticket-41\n');
    const replay = await bash(project, grep('--ticket-42')); assert.equal(replay.failed, false, replay.text); assert.equal(replay.text, '--ticket-42\n');
    for (const [workspace, arg] of [[other, '--ticket-42'], [project, '--ticket-420']]) {
      const denied = await bash(workspace, grep(arg), ['Deny']);
      assert.equal(denied.failed, true); assert.match(denied.text, /User denied/);
    }
  });

  await t.test('a nested pi -p gets a complete reply with only child state and one approved endpoint', async () => {
    const auth = dir => readFileSync(join(dir, 'auth.json'), 'utf8');
    const before = [auth(parent), auth(child)];
    const fs = 'file:' + child, net = 'net:' + endpoint;
    const words = ['--', 'env', 'PI_CODING_AGENT_DIR=' + child,
      process.execPath, cli, ...flags, '--no-tools', '-p', 'Reply to the local test.'];
    const isolated = `test ! -r ${quote(join(child, 'auth.json'))} && test ! -w ${quote(parent)}`;
    const nested = (...resources) => `${isolated} && ` + ['permit', ...resources, ...words].map(quote).join(' ') + ` && ${isolated}`;
    const denied = await bash(project, nested(fs, net), ['Deny']); assert.equal(denied.failed, true); assert.equal(childRequests, 0);
    assert.match(denied.text, /User denied/);
    for (const resource of [fs, net]) {
      const partial = await bash(project, nested(resource), ['Allow once']); assert.equal(partial.failed, true, partial.text);
      assert.doesNotMatch(partial.text, /child-fixture-reply|User denied|timed out/i); assert.equal(childRequests, 0);
    }
    const approved = await bash(project, nested(fs, net), ['Allow once']); assert.equal(approved.failed, false, approved.text);
    assert.equal(approved.seen.length, 1); assert.ok(approved.seen[0].title.includes(`Requested access: file:${child}, net:${endpoint}\n`));
    assert.equal(approved.text.trim(), 'child-fixture-reply'); assert.equal(childRequests, 1);
    assert.match(JSON.stringify(toolReplies.at(-1)), /child-fixture-reply/);
    assert.deepEqual([auth(parent), auth(child)], before);
    for (const dir of [parent, child]) assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.lock')), []);
  });
});
