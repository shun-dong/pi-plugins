import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getPackageDir } from '@earendil-works/pi-coding-agent';
import { Gateway } from '../src/gateway.js';
import { ExecutionController } from '../src/controller.js';
import { settings } from '../src/config.js';

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'pi-permit-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'work'), other = join(base, 'other'), agentDir = join(base, 'agent');
  for (const path of [cwd, other, agentDir]) mkdirSync(path);
  const config = settings({ permission: { defaultMode: 'manual' }, sandbox: {
    network: { mode: 'off' }, filesystem: { readBase: 'minimal', writableTemp: false } } });
  const runtime = { piDir: realpathSync(getPackageDir()), agentDir };
  const choices = [], prompts = [];
  const ctx = { mode: 'rpc', hasUI: true, ui: { select: async (title, options) => {
    prompts.push(title);
    const next = choices.shift();
    assert.ok(options.includes(next), 'Unexpected prompt: ' + title + '\n' + options);
    return next;
  } } };
  function session(workspace) {
    const gate = new Gateway(agentDir, workspace, config);
    const controller = new ExecutionController(gate, runtime);
    async function run(command, timeout = 5) {
      const output = [];
      const code = await controller.execute(ctx, { id: 'bash-test', tool: 'bash', cwd: workspace, args: { command } }, {},
        ['/bin/bash', '-c', command], { timeout, stdout: b => output.push(b), stderr: b => output.push(b) });
      return { code, text: Buffer.concat(output).toString() };
    }
    return { run, gate };
  }
  return { base, cwd, other, choices, prompts, ctx, session, ...session(cwd) };
}

test('permit in offline bwrap runs only the approved child and preserves argv, stdin, output and exit', async t => {
  const f = fixture(t);
  const input = join(f.base, 'space here.txt');
  writeFileSync(input, '--ticket-42\n');
  f.choices.push('Allow once');
  const a = await f.run(`permit '@file:${input}' -- grep -F -- '--ticket-42' '${input}' && ! test -r '${input}'`);
  assert.deepEqual(a, { code: 0, text: '--ticket-42\n' });
  assert.match(f.prompts[0], /Originating Bash command/);
  assert.match(f.prompts[0], /Executable: .*grep/);
  f.choices.push('Allow once');
  const b = await f.run(`printf 'input text' | permit 'file:${input}' -- tee -- '${input}'`);
  assert.deepEqual(b, { code: 0, text: 'input text' });
  assert.equal(readFileSync(input, 'utf8'), 'input text');
  assert.match(f.prompts.at(-1), /stdin: input text/);
  f.choices.push('Allow once');
  assert.deepEqual(await f.run(`permit '@file:${input}' -- sh -c 'printf err >&2; exit 17'`), { code: 17, text: 'err' });
  assert.deepEqual(f.choices, []);
});

test('remembered argv commands are not ambient; scope, input and compound grants remain distinct', async t => {
  const f = fixture(t);
  const file = join(f.base, 'value'); writeFileSync(file, 'fixed');
  const ask = `permit @file:${file} -- cat`;
  f.choices.push('Remember command', 'Global');
  assert.deepEqual(await f.run(`printf one | ${ask}`), { code: 0, text: 'one' });
  const other = f.session(f.other);
  assert.deepEqual(await other.run(`printf one | ${ask}`), { code: 0, text: 'one' });
  f.choices.push('Deny');
  assert.notEqual((await other.run(`printf two | ${ask}`)).code, 0);
  assert.notEqual((await other.run(`cat ${file}`)).code, 0);
  const count = f.prompts.length;
  assert.match((await other.run(`permit file:${file} net:local.example -- touch ${file}`)).text, /network is off/);
  assert.equal(f.prompts.length, count);
});

test('mixed expansion commits all listed resources once, globally, with no partial grants on denial', async t => {
  const f = fixture(t), first = join(f.base, 'first'), second = join(f.base, 'second');
  mkdirSync(second); const entry = join(second, 'note');
  writeFileSync(first, 'A'); writeFileSync(entry, 'B');
  const cmd = `permit @file:${first} @file:${second} -- cat ${first} ${entry}`;
  f.choices.push('Deny');
  assert.notEqual((await f.run(cmd)).code, 0);
  assert.equal(f.prompts.length, 1); assert.deepEqual(f.gate.resources(), []);
  f.choices.push('Expand sandbox', 'Global');
  assert.deepEqual(await f.run(cmd + ` && ! test -r ${first} && ! test -d ${second}`), { code: 0, text: 'AB' });
  const other = f.session(f.other);
  assert.deepEqual(await other.run(`cat ${first} ${entry} && ! test -w ${second}`), { code: 0, text: 'AB' });
  const stored = f.gate.global.list(); assert.equal(stored.length, 2);
  assert.equal(stored.find(r => r.resource.path === second).directory, true);
  f.gate.global.change(stored.find(r => r.resource.path === first));
  assert.notEqual((await other.run(`cat ${first}`)).code, 0);
  assert.deepEqual(await other.run(`cat ${entry}`), { code: 0, text: 'B' });
  rmSync(second, { recursive: true }); writeFileSync(second, 'different type');
  assert.notEqual((await other.run(`cat ${second}`)).code, 0);
  f.choices.push('Deny'); assert.match((await other.run(`permit @file:${second} -- cat ${second}`)).text, /User denied/);
  rmSync(second); symlinkSync(f.cwd, second);
  assert.deepEqual(await other.run(`test ! -d ${second}`), { code: 0, text: '' });
});

test('permit works from a descendant with closed FDs; cwd stays inside the original workspace', async t => {
  const f = fixture(t), file = join(f.base, 'sample'), sub = join(f.cwd, 'sub');
  writeFileSync(file, 'input'); mkdirSync(sub);
  f.choices.push('Allow once');
  const cmd = `cd sub && python3 -c 'import subprocess; subprocess.run(["permit", "@file:${file}", "--", "pwd"], close_fds=True, check=True)'`;
  assert.deepEqual(await f.run(cmd), { code: 0, text: sub + '\n' });
  const count = f.prompts.length;
  assert.match((await f.run(`cd / && permit @file:${file} -- pwd`)).text, /originating workspace/);
  assert.equal(f.prompts.length, count);
});

test('a changed executable is not run after approval; the same script works when unchanged', async t => {
  const f = fixture(t), script = join(f.cwd, 'helper'), file = join(f.base, 'output');
  const original = '#!/bin/sh\nprintf original > "$1"\n';
  writeFileSync(script, original, { mode: 0o700 }); writeFileSync(file, 'before');
  f.ctx.ui.select = async () => { writeFileSync(script, '#!/bin/sh\nprintf changed > "$1"\n'); return 'Allow once'; };
  const cmd = `permit file:${file} -- ./helper ${file}`;
  assert.match((await f.run(cmd)).text, /executable changed/i);
  assert.equal(readFileSync(file, 'utf8'), 'before');
  writeFileSync(script, original);
  f.ctx.ui.select = async () => 'Allow once';
  assert.equal((await f.run(cmd)).code, 0);
  assert.equal(readFileSync(file, 'utf8'), 'original');
});

test('stopping the caller dismisses an outstanding broker approval even if its RPC client never answers', async t => {
  const f = fixture(t), file = join(f.base, 'file');
  writeFileSync(file, 'unchanged');
  const started = Promise.withResolvers();
  f.ctx.ui.select = () => { started.resolve(); return new Promise(() => {}); };
  const pending = f.run(`permit file:${file} -- touch ${file}`, 4);
  await Promise.race([started.promise, pending]);
  f.gate.invalidate();
  await assert.rejects(pending, /Permissions changed/);
  assert.deepEqual(f.gate.rules.list(), []);
});

const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";

test('permit preserves empty, multiline, Unicode and option-like argv without reinterpreting them', async t => {
  const f = fixture(t), file = join(f.base, "Sam's notes @ 2");
  writeFileSync(file, 'sample');
  const args = ['', ' ', 'a\tb\nc', 'caf\u00e9', 'cafe\u0301', '🧪', "a'b", '"$HOME"', '*.txt', '--', '--reason', '-p', '@file:/argument', 'net:argument'];
  const program = 'import json,sys; print(json.dumps(sys.argv[1:], ensure_ascii=False))';
  f.choices.push('Allow once');
  const result = await f.run(['permit', '--reason', 'Read a filename containing a quote', '@file:' + file, '--', 'python3', '-Ic', program, ...args].map(quote).join(' '));
  assert.equal(result.code, 0, result.text);
  assert.deepEqual(JSON.parse(result.text), args);
  assert.equal(f.prompts.length, 1);
  assert.ok(f.prompts[0].includes('Requested access: @file:' + file + '\n'));
});

test('stdin is limited in bytes: 65536 valid UTF-8 bytes arrive intact; invalid input cannot run tee', async t => {
  const f = fixture(t), output = join(f.base, 'output');
  const exact = Buffer.from('🧪'.repeat(16384));
  assert.equal(exact.length, 65536);
  const cmd = `permit file:${output} -- tee -- ${output} <input >/dev/null`;
  for (const bytes of [Buffer.alloc(0), Buffer.concat([exact.subarray(0, -4), Buffer.from('abc')]), exact]) {
    writeFileSync(join(f.cwd, 'input'), bytes); writeFileSync(output, 'before');
    f.choices.push('Allow once');
    assert.deepEqual(await f.run(cmd), { code: 0, text: '' });
    assert.deepEqual(readFileSync(output), bytes);
  }
  const before = f.prompts.length;
  for (const [bytes, message] of [[Buffer.concat([exact, Buffer.from('x')]), /64 KiB/],
    [exact.subarray(0, -1), /utf-8/i], [Buffer.from([0x61, 0, 0x62]), /Invalid broker request/]]) {
    writeFileSync(join(f.cwd, 'input'), bytes); writeFileSync(output, 'untouched');
    const r = await f.run(cmd);
    assert.notEqual(r.code, 0); assert.match(r.text, message);
    assert.equal(readFileSync(output, 'utf8'), 'untouched');
  }
  assert.equal(f.prompts.length, before);
});

test('argv and resource count limits reject only the oversized request, leaving the channel usable', async t => {
  const f = fixture(t), file = join(f.base, 'input'); writeFileSync(file, 'ok');
  const args = Array(256).fill('x').join(' '), resources = Array(32).fill('@file:' + file).join(' ');
  f.choices.push('Allow once', 'Allow once');
  const r = await f.run(`set -e\n` +
    `permit ${resources} -- true ${args}\n` +
    `if permit ${resources} @file:${file} -- true; then exit 91; fi\n` +
    `if permit @file:${file} -- true ${args} x; then exit 92; fi\n` +
    `permit @file:${file} -- cat ${file}`);
  assert.equal(r.code, 0, r.text); assert.match(r.text, /ok$/);
  assert.equal(r.text.match(/Invalid broker request/g)?.length, 2);
  assert.equal(f.prompts.length, 2);
});

test('parallel permit clients in two shells keep their replies, exit status and stdin separate', async t => {
  const f = fixture(t), file = join(f.base, 'shared'); writeFileSync(file, 'file:');
  const observed = [];
  f.ctx.ui.select = async title => {
    const job = /^Reason: (job-[AB]-[1-6])$/m.exec(title)?.[1]; assert.ok(job, title);
    observed.push(job); return job.endsWith('-3') ? 'Deny' : 'Allow once';
  };
  const sessions = [[f, f.cwd, 'A'], [f.session(f.other), f.other, 'B']];
  const results = await Promise.all(sessions.map(([s, , id]) => s.run(`
    for i in {1..6}; do (
      job=job-${id}-$i
      printf %s "$job" | permit --reason "$job" @file:${file} -- cat ${file} - >"$i.out" 2>"$i.err"
      echo $? >"$i.rc"
    ) & done; wait`, 12)));
  for (const r of results) assert.equal(r.code, 0, r.text);
  assert.equal(new Set(observed).size, 12); assert.equal(observed.length, 12);
  for (const [, dir, id] of sessions) for (let i = 1; i <= 6; i++) {
    const read = suffix => readFileSync(join(dir, `${i}.${suffix}`), 'utf8');
    assert.equal(Number(read('rc')), i === 3 ? 1 : 0);
    assert.equal(read('out'), i === 3 ? '' : `file:job-${id}-${i}`);
    if (i === 3) assert.match(read('err'), /User denied/); else assert.equal(read('err'), '');
  }
});

test('revoking an already running scoped child leaves the old shell alive but without a broker', async t => {
  const f = fixture(t), out = join(f.base, 'outside'); writeFileSync(out, 'before');
  f.choices.push('Allow once');
  const held = f.run(`permit file:${out} -- sh -c 'echo started > "$1"; while test ! -f release; do sleep .02; done; echo late > "$1"' sh ${out}
    first=$?; touch first-ended
    while test ! -f release; do sleep .02; done
    permit file:${out} -- tee ${out} <<< old-channel >/dev/null
    second=$?; test "$first" -ne 0 && test "$second" -ne 0 && printf 'outer-alive'`, 12);
  async function waitFor(check) {
    const end = Date.now() + 8000;
    while (!check() && Date.now() < end) await Promise.race([sleep(20), held.then(r => { throw new Error('Shell ended early: ' + r.text); })]);
    assert.ok(check(), 'Expected synchronization marker');
  }
  try {
    await waitFor(() => readFileSync(out, 'utf8') === 'started\n');
    f.gate.escalation = false; f.gate.revokeElevation();
    await waitFor(() => existsSync(join(f.cwd, 'first-ended')));
    f.gate.escalation = true;
    writeFileSync(join(f.cwd, 'release'), '');
    const result = await held; assert.equal(result.code, 0, result.text); assert.match(result.text, /outer-alive$/);
    assert.equal(readFileSync(out, 'utf8'), 'started\n'); assert.equal(f.prompts.length, 1);
    f.choices.push('Allow once');
    assert.equal((await f.run(`permit @file:${out} -- cat ${out}`)).text, 'started\n');
  } finally { f.gate.invalidate(); await held.catch(() => {}); }
});

test('a slow pipe consumer receives complete binary stdout, independent stderr and the original exit code', async t => {
  const f = fixture(t), file = join(f.base, 'fixture'); writeFileSync(file, 'sample');
  const size = 8 * 1024 * 1024, bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = i % 256;
  const hash = createHash('sha256').update(bytes).digest('hex');
  const producer = `import sys; sys.stdout.buffer.write(bytes(range(256))*${size / 256}); sys.stderr.buffer.write(bytes([0,255,65])); sys.exit(17)`;
  const consumer = 'import hashlib,sys,time\nh=hashlib.sha256()\nwhile data := sys.stdin.buffer.read(32768):\n h.update(data); time.sleep(.002)\nprint(h.hexdigest())';
  f.choices.push('Allow once');
  const r = await f.run(`permit @file:${file} -- python3 -Ic ${quote(producer)} 2>err | python3 -Ic ${quote(consumer)}\n` +
    `printf '%s:%s' "\${PIPESTATUS[0]}" "\${PIPESTATUS[1]}"`, 15);
  assert.deepEqual(r, { code: 0, text: hash + '\n17:0' });
  assert.deepEqual(readFileSync(join(f.cwd, 'err')), Buffer.from([0, 255, 65]));
});

test('short stdout and stderr readers leave the next permit in the same shell usable', async t => {
  const f = fixture(t), file = join(f.base, 'data');
  writeFileSync(file, Buffer.alloc(4 * 1024 * 1024, 65));
  f.choices.push('Allow once', 'Allow once', 'Allow once');
  const producer = 'cat "$1"; while test ! -f release; do sleep .02; done; touch late';
  const r = await f.run(`permit @file:${file} -- sh -c ${quote(producer)} sh ${file} 2>err | head -c 1
    printf ':%s:%s:' "\${PIPESTATUS[0]}" "\${PIPESTATUS[1]}"
    touch release
    permit @file:${file} -- sh -c 'cat "$1" >&2' sh ${file} 2>&1 >out | head -c 1
    printf ':%s:%s:' "\${PIPESTATUS[0]}" "\${PIPESTATUS[1]}"
    permit @file:${file} -- head -c 2 ${file}`);
  assert.equal(r.code, 0, r.text);
  assert.equal(r.text, 'A:141:0:A:141:0:AA');
  assert.equal(readFileSync(join(f.cwd, 'err'), 'utf8'), '');
  assert.equal(readFileSync(join(f.cwd, 'out'), 'utf8'), '');
  assert.equal(existsSync(join(f.cwd, 'late')), false);
  assert.equal(f.prompts.length, 3);
});

test('permit -p in bwrap proposes one grant, leaves the shell unprivileged and runs only a later matching request', async t => {
  const f = fixture(t), file = join(f.base, 'tickets'); writeFileSync(file, 'T-42\n');
  const resource = `@file:${file}`;
  const cmd = `permit --reason 'several lookups' ${resource} -p '/grep -F -- T-[0-9]+ ${file}/'`;
  for (const [malformed, error] of [[cmd + ' -- grep', /one quoted rule/], ['printf hi | ' + cmd, /empty stdin/]]) {
    const result = await f.run(malformed); assert.notEqual(result.code, 0); assert.match(result.text, error);
  }
  assert.deepEqual(f.prompts, []);
  f.choices.push('Remember command', 'Project');
  const result = await f.run(`${cmd} && ! test -r '${file}'`);
  assert.deepEqual(result, { code: 0, text: 'Command grant approved [Project]. No command ran.\n' });
  assert.match(f.prompts[0], /Save a reusable command grant/); assert.match(f.prompts[0], /several lookups/);
  const fresh = f.session(f.cwd);
  assert.deepEqual(await fresh.run(`permit ${resource} -- grep -F -- T-42 ${file}`), { code: 0, text: 'T-42\n' });
  f.choices.push('Deny'); assert.match((await fresh.run(`permit ${resource} -- grep -F -- T-42x ${file}`)).text, /User denied/);
  assert.deepEqual(f.choices, []); assert.deepEqual(f.gate.resources(), []);
});
