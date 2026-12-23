import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseResource } from './rules.js';
import { digest } from './matching.js';
import { MAX_COMMAND, parseCommand } from './notation.js';

const launcher = fileURLToPath(new URL('./exec.py', import.meta.url));
export const toolPath = runtime => [dirname(process.execPath), join(runtime.agentDir, 'bin'), '/usr/local/bin', '/usr/bin', '/bin'];
const string = s => typeof s === 'string' && !s.includes('\0') && s.isWellFormed();
const LIMIT = 512 * 1024;

export function resolveExecutable(program, dir, runtime) {
  for (const path of program.includes('/') ? [resolve(dir, program)] : toolPath(runtime).map(base => join(base, program))) {
    try {
      const target = realpathSync(path);
      const stat = statSync(target, { bigint: true });
      accessSync(target, constants.X_OK);
      if (stat.isFile()) return { path: target, stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') };
    } catch (error) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error; }
  }
  throw new Error('Executable not found: ' + program);
}

// The client supplies argv, never a sandbox root, caller identity, environment or decision.
export function prepareExec(parent, msg, runtime) {
  const { resources, program, argv, stdin, reason, cwd } = msg;
  const propose = Object.hasOwn(msg, 'proposal');
  if (!Array.isArray(resources) || !resources.length || resources.length > 32 || !resources.every(string) ||
      !string(reason) || reason.length > 4096 || !string(cwd) || !isAbsolute(cwd)) throw new Error('Invalid broker request');
  if (propose) {
    if (!string(msg.proposal) || !msg.proposal || msg.proposal.length > MAX_COMMAND ||
        Object.keys(msg).some(k => !['id', 'resources', 'reason', 'cwd', 'proposal'].includes(k))) throw new Error('Invalid grant proposal');
  } else if (!string(program) || !program || !Array.isArray(argv) || argv.length > 256 || !argv.every(string) ||
      !string(stdin) || Buffer.byteLength(stdin) > 65536) throw new Error('Invalid broker request');
  const runCwd = realpathSync(cwd);
  const sub = relative(parent.cwd, runCwd);
  if (isAbsolute(sub) || sub === '..' || sub.startsWith('..' + sep)) throw new Error('Run permit from within the originating workspace');
  const host = resources.includes('host');
  if (host && resources.length !== 1) throw new Error('Use either scoped or unsandboxed permissions');
  const grants = host ? [] : resources.map(parseResource);
  const args = propose ? parseCommand(msg.proposal) : { program, argv, ...(stdin && { stdin }) };
  const binary = resolveExecutable(args.program, runCwd, runtime);
  const action = { id: parent.id, origin: { tool: parent.tool, command: parent.args.command }, tool: propose ? 'grant' : 'exec',
    cwd: parent.cwd, runCwd, args, executable: binary, stdinHash: digest(propose ? '' : stdin) };
  const request = { sandbox_permissions: host ? 'require_escalated' : 'use_default', additional_permissions: grants,
    justification: reason || 'Explicit permit request from the originating Bash call' };
  if (propose) return { action, request }; // No launcher, argv or child stdin for a grant.
  return { action, request, argv: ['/usr/bin/python3', '-I', '-S', launcher, binary.stamp, binary.path, program, ...argv], input: stdin };
}

// One preconnected bidirectional stream per outer shell. Never listen on a host path/port.
// The namespace-local client lock serializes cooperative callers. Malformed/pipelined frames
// close this channel; a client cannot enqueue unbounded nested executions.
export function serveBroker(stream, execute, parentSignal) {
  const life = new AbortController(), signal = AbortSignal.any([life.signal, parentSignal]);
  let chunks = [], size = 0, job, task = Promise.resolve();
  const paused = new Set();
  const resume = () => {
    for (const pipe of paused) pipe.resume();
    paused.clear();
  };
  const stop = () => { life.abort(new Error('Broker disconnected')); stream.destroy(); resume(); };
  const send = (msg, producer) => {
    if (signal.aborted) return;
    // Keep a hard ceiling for control frames, which have no producer to pause.
    if (stream.writableLength > 2 * 1024 * 1024) return stop();
    // Bound the queue by propagating socket backpressure to the actual child
    // pipes. Both share the socket; closing it must release both as well.
    if (!stream.write(JSON.stringify(msg) + '\n') && producer) {
      producer.pause();
      paused.add(producer);
    }
  };
  stream.on('drain', resume);
  stream.on('error', stop).once('close', stop).once('end', stop);
  parentSignal.addEventListener('abort', stop, { once: true });
  if (parentSignal.aborted) stop();
  stream.on('data', b => {
    size += b.length;
    if (size > (job?.busy ? 128 : LIMIT)) return stop(); // Only a short cancellation can arrive mid-job.
    chunks.push(b);
    const nl = b.indexOf(10);
    if (nl < 0) return;
    if (nl !== b.length - 1) return stop();
    let msg;
    try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return stop(); }
    if (!msg || typeof msg.id !== 'string' || !/^[a-f0-9]{32}$/.test(msg.id)) return stop();
    chunks = []; size = 0;
    const { id } = msg;
    if ('cancel' in msg) {
      if (msg.cancel !== true || Object.keys(msg).length !== 2 || job?.id !== id || job.cancel.signal.aborted) return stop();
      job.cancel.abort(new Error('Output pipe closed'));
      resume();
      // An exit frame may already be queued when the reader goes away. Ack
      // even in that case so the client knows when it can unlock the channel.
      if (!job.busy) send({ id, cancelled: true });
      return;
    }
    if (job?.busy) return stop();
    const cancel = new AbortController();
    job = { id, busy: true, cancel };
    const output = key => (b, pipe) => {
      if (!cancel.signal.aborted) send({ id, [key]: b.toString('base64') }, pipe);
    };
    task = (async () => {
      let result;
      try {
        const io = { signal: AbortSignal.any([signal, cancel.signal]), stdout: output('out'), stderr: output('err') };
        result = { exit: await execute(msg, io) };
      } catch (error) { result = { exit: 1, error: String(error.message).slice(0, 8192) }; }
      job.busy = false;
      send(cancel.signal.aborted ? { id, cancelled: true } : { id, ...result });
    })();
  });
  return async () => { parentSignal.removeEventListener('abort', stop); stop(); await task; };
}
