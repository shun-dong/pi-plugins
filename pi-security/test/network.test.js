import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, writeFileSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getPackageDir } from '@earendil-works/pi-coding-agent';
import { proxyServer } from '../src/proxy.js';
import { proxyPolicy } from '../src/network.js';
import { settings } from '../src/config.js';
import { Gateway } from '../src/gateway.js';
import { ExecutionController } from '../src/controller.js';

// Feed a real Unix socketpair into Node's HTTP parser. This needs neither
// DNS nor a listening network socket and also works in an offline CI sandbox.
async function request(server, wire, until = '') {
  const child = spawn('/usr/bin/python3', ['-I', '-c', [
    'import os,signal,sys', 'signal.alarm(4)', 's=os.fdopen(3,"r+b", buffering=0)',
    's.write(sys.argv[1].encode())', 'data=s.read(8192)',
    'while sys.argv[2].encode() not in data:', ' chunk=s.read(8192)', ' if not chunk: break', ' data+=chunk',
    'sys.stdout.buffer.write(data)', 
  ].join('\n'), wire, until], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const received = [], errors = [];
  child.stdout.on('data', chunk => received.push(chunk));
  child.stderr.on('data', chunk => errors.push(chunk));
  server.emit('connection', child.stdio[3]);
  const [code] = await once(child, 'close');
  assert.equal(code, 0, Buffer.concat(errors).toString());
  return Buffer.concat(received).toString();
}

test('HTTP and CONNECT authorize the wire destination independently for each execution', async t => {
  const observed = [[], []];
  const controllers = [new AbortController(), new AbortController()];
  const servers = controllers.map((c, i) => proxyServer(d => {
    observed[i].push(d);
    throw new Error('denied');
  }, c.signal));
  t.after(() => controllers.forEach(c => c.abort()));
  const responses = await Promise.all([
    request(servers[0], 'GET http://first.example:8080/ HTTP/1.1\r\nHost: ignored.example\r\nConnection: close\r\n\r\n'),
    request(servers[1], 'CONNECT second.example:443 HTTP/1.1\r\nHost: ignored.example\r\n\r\n'),
  ]);
  for (const response of responses) assert.match(response, /^HTTP\/1.1 403/);
  assert.deepEqual(observed, [[{ kind: 'net.connect', host: 'first.example', port: 8080 }],
    [{ kind: 'net.connect', host: 'second.example', port: 443 }]]);
});

test('whitelisted private and unlisted public HTTP/CONNECT transfer bytes with the checked address', async t => {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const gate = new Gateway('/unused', '/project', settings({ sandbox: { network: { allow: [{ host: '127.0.0.1', port: 8080 }] } } }));
  const check = proxyPolicy(gate, gate.config.sandbox.network.allow);
  const ips = { '127.0.0.1': '127.0.0.1', 'public.example': '93.184.216.34' };
  const seen = [];
  const dial = ({ host, port }) => {
    seen.push(host);
    assert.equal(port, 8080);
    const child = spawn('/usr/bin/python3', ['-I', '-c', [
      'import os,signal', 'signal.alarm(4)', 's=os.fdopen(3,"r+b", buffering=0)',
      'data=s.read(8192)', 'assert data.startswith(b"GET /sample HTTP/1.1")',
      's.write(b"HTTP/1.1 200 OK\\r\\nContent-Length: 15\\r\\nConnection: close\\r\\n\\r\\nsocketpair-body")',
    ].join('\n')], { stdio: ['ignore', 'ignore', 'inherit', 'pipe'] });
    const socket = child.stdio[3];
    process.nextTick(() => socket.emit('connect'));
    return socket;
  };
  const server = proxyServer(check, lifetime.signal, { dial, resolveHost: async host => ({ address: ips[host] }) });
  for (const [mode, authority] of [['whitelist', '127.0.0.1:8080'], ['blacklist', 'public.example:8080']]) {
    gate.networkMode = mode;
    const get = 'GET /sample HTTP/1.1\r\nHost: ' + authority + '\r\nConnection: close\r\n\r\n';
    const httpReply = await request(server, get.replace('/sample', 'http://' + authority + '/sample'), 'socketpair-body');
    assert.match(httpReply, /^HTTP\/1.1 200 OK/);
    const tunnel = await request(server, 'CONNECT ' + authority + ' HTTP/1.1\r\nHost: ignored\r\n\r\n' + get, 'socketpair-body');
    assert.match(tunnel, /200 Connection Established[\s\S]*socketpair-body/);
  }
  assert.deepEqual(seen, ['127.0.0.1', '127.0.0.1', '93.184.216.34', '93.184.216.34']);
});

test('blacklist refuses explicit denies before DNS and checks the resolved IP before dialing', async t => {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const gate = new Gateway('/unused', '/project', settings({ sandbox: { network: { mode: 'blacklist',
    allow: [{ host: 'blocked.example', port: 443 }, { host: '127.0.0.1', port: 443 }],
    deny: [{ host: 'blocked.example', port: 443 }, { host: '93.184.216.34', port: 443 }] } },
    permission: { deny: [{ kind: 'net.connect', host: 'other.example', port: 443 }] } }));
  const resolved = [], dial = t.mock.fn();
  const server = proxyServer(proxyPolicy(gate, gate.config.sandbox.network.allow), lifetime.signal, { dial,
    resolveHost: async host => { resolved.push(host); return { address: host === 'local.example' ? '127.0.0.1' : '93.184.216.34' }; } });
  for (const [method, target] of [['CONNECT', 'Blocked.Example.:443'], ['GET', 'http://other.example:443/'],
    ['GET', 'http://alias.example:443/'], ['CONNECT', 'local.example:443'], ['CONNECT', '127.0.0.1:8443']]) {
    assert.match(await request(server, `${method} ${target} HTTP/1.1\r\nHost: ignored\r\n\r\n`), /^HTTP\/1.1 403/);
  }
  assert.deepEqual(resolved, ['alias.example', 'local.example']);
  assert.equal(dial.mock.callCount(), 0);
});

test('revocation interrupts a real proxy client during approval', async () => {
  const lifetime = new AbortController();
  const started = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const server = proxyServer(() => { started.resolve(); return answer.promise; }, lifetime.signal);
  const pending = request(server, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n');
  await started.promise;
  lifetime.abort();
  answer.resolve();
  assert.equal(await pending, '');
});

test('a network mode change revokes a pending endpoint approval without saving it', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-net-pending-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const gate = new Gateway(cwd, cwd, settings({ permission: { defaultMode: 'manual' } }));
  const controller = new ExecutionController(gate, {});
  const started = Promise.withResolvers(), answer = Promise.withResolvers();
  const ctx = { hasUI: true, mode: 'rpc', ui: { select() { started.resolve(); return answer.promise; } } };
  const blocked = assert.rejects(controller.execute(ctx, { tool: 'read', cwd, args: { path: 'sample' } },
    { additional_permissions: [{ kind: 'net.connect', host: 'service.example', port: 443 }], justification: 'test' },
    ['/bin/true']), /Network mode changed/);
  await started.promise;
  controller.setNetwork('off');
  controller.setNetwork('whitelist');
  answer.resolve('Remember command');
  await blocked;
  assert.deepEqual(gate.rules.list(), []);
});

test('curl in bwrap reaches only the approved TCP endpoint via HTTP and CONNECT', async t => {
  let opened = Promise.withResolvers(), closed = Promise.withResolvers();
  const origin = http.createServer((req, res) => {
    if (req.url !== '/hold') return res.end('from-real-origin');
    res.write('streaming');
    res.once('close', closed.resolve);
    opened.resolve();
  });
  origin.listen(0, '127.0.0.1');
  try { await once(origin, 'listening'); }
  catch (error) {
    if (process.env.REQUIRE_PROXY === '1' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    return t.skip('host forbids a real loopback TCP listener (' + error.code + ')');
  }
  t.after(() => origin.close());
  const root = mkdtempSync(join(tmpdir(), 'pi-net-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work'), agentDir = join(root, 'agent');
  mkdirSync(cwd); mkdirSync(agentDir);
  const port = origin.address().port;
  const config = settings({ sandbox: { network: { mode: 'whitelist', allow: [{ host: '127.0.0.1', port }] } } });
  const controller = new ExecutionController(new Gateway(agentDir, cwd, config), { agentDir, piDir: realpathSync(getPackageDir()) });
  const run = async command => {
    const output = [];
    const code = await controller.execute({ hasUI: false }, { cwd, tool: 'bash', args: { command } }, {}, ['/bin/bash', '-c', command],
      { timeout: 5, stdout: b => output.push(b), stderr: b => output.push(b) });
    assert.equal(code, 0, Buffer.concat(output).toString());
    return Buffer.concat(output).toString();
  };
  const url = 'http://127.0.0.1:' + port;
  for (const option of ['', '--proxytunnel']) assert.equal(await run('curl -fsS ' + option + ' ' + url), 'from-real-origin');
  assert.equal(await run("curl -s -o /dev/null -w '%{http_code}' http://forbidden.example"), '403');
  await run('! curl --noproxy "*" -fsS --max-time 1 ' + url);
  // Tightening blacklist to whitelist closes existing connections; the shell can
  // reconnect to an endpoint that the new policy still permits.
  controller.setNetwork('blacklist');
  const reconnect = run(`curl -fsS ${url}/hold >/dev/null 2>&1 || true; curl -fsS ${url}`);
  await Promise.race([opened.promise, reconnect]);
  controller.setNetwork('whitelist');
  assert.equal(await reconnect, 'from-real-origin');
  opened = Promise.withResolvers();
  closed = Promise.withResolvers();
  // Keep one sandboxed shell alive through both transitions.
  const held = run([
    'curl -fsS ' + url + '/hold >/dev/null 2>&1 || true',
    "test \"$(curl -s -o /dev/null -w '%{http_code}' " + url + ")\" = 403 || exit 1",
    'touch offline-observed',
    'while test ! -f continue-test; do sleep .02; done',
    'curl -fsS ' + url,
  ].join('\n'));
  await Promise.race([opened.promise, held]);
  controller.setNetwork('off');
  const deadline = Date.now() + 3000;
  while (!existsSync(join(cwd, 'offline-observed')) && Date.now() < deadline) {
    await Promise.race([held, new Promise(resolve => setTimeout(resolve, 20))]);
  }
  assert.ok(existsSync(join(cwd, 'offline-observed')));
  controller.setNetwork('whitelist');
  writeFileSync(join(cwd, 'continue-test'), '');
  assert.equal(await held, 'from-real-origin');
  await Promise.race([closed.promise, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('upstream remained open after revocation')), 2000);
    timer.unref();
  })]);
});
