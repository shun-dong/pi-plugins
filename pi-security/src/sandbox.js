import { spawn } from 'node:child_process';
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readlinkSync, realpathSync, readSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { controlNames, guardDirectory, mountRegistry } from './mount-guards.js';
import { sandboxGrantAllowsWrite } from './rules.js';
import { toolPath } from './broker.js';

const source = dirname(fileURLToPath(import.meta.url));
const userHome = homedir();
const homeRoot = existsSync(userHome) ? realpathSync(userHome) : userHome;
const inside = (path, root) => path === root || path.startsWith(root === '/' ? '/' : root + '/');
const platform = ['/bin', '/sbin', '/usr', '/etc', '/lib', '/lib64', '/nix/store', '/run/current-system/sw'];

// Resolve the existing prefix of a policy path, including dangling symlinks.
// A missing component needs a mount point only if its parent is exposed.
function policyPath(path, links = 0) {
  if (links > 40) throw new Error('Too many symlinks in sandbox policy: ' + path);
  if (path === '/') return path;
  const canonical = join(policyPath(dirname(path), links), basename(path));
  const stat = lstatSync(canonical, { throwIfNoEntry: false });
  return stat?.isSymbolicLink() ? policyPath(resolve(dirname(canonical), readlinkSync(canonical)), links + 1) : canonical;
}

function gitMetadata(cwd) {
  function firstLine(path) {
    const buffer = Buffer.alloc(4096);
    let fd;
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return '';
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      if (!fstatSync(fd).isFile()) return '';
      const line = buffer.toString('utf8', 0, readSync(fd, buffer)).split('\n', 1)[0].trim();
      return line.includes('\0') ? '' : line;
    } catch (error) {
      if (['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return '';
      throw error;
    } finally { if (fd !== undefined) closeSync(fd); }
  }
  const target = /^gitdir:\s*(.+)$/.exec(firstLine(join(cwd, '.git')));
  if (!target) return [];
  const dir = resolve(cwd, target[1]);
  if (!existsSync(dir)) return [];
  const common = firstLine(join(dir, 'commondir'));
  return common && existsSync(resolve(dir, common)) ? [dir, resolve(dir, common)] : [dir];
}

function mountPlan(action, runtime, socket, fds, cleanups) {
  const args = ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--disable-userns',
    '--die-with-parent', '--new-session', '--cap-drop', 'ALL'];
  const writable = action.profile === 'workspace-write';
  const types = new Map();
  const roots = new Map();
  const mounted = new Map();
  const denies = (action.deny ?? []).filter(rule => rule.path).map(rule => ({ ...rule, path: policyPath(rule.path) }));
  const modeAt = path => {
    for (;;) {
      if (mounted.has(path)) return mounted.get(path);
      if (path === '/') return undefined;
      path = dirname(path);
    }
  };
  function root(path, write, required = false) {
    if (realpathSync(path) !== path) throw new Error('Sandbox mount requires a canonical path: ' + path);
    const previous = roots.get(path);
    roots.set(path, { write: write || Boolean(previous?.write), required: required || Boolean(previous?.required) });
  }
  function grantRoot(path, write, directory) {
    const type = directory ? 'directory' : 'file';
    if (types.has(path) && types.get(path) !== type) throw new Error('Grant target changed: ' + path);
    types.set(path, type);
    root(path, write);
  }
  function checkGrantType(path, stat) {
    const type = types.get(path);
    if (type === 'file' && !stat.isFile()) throw new Error('File grant requires a regular file: ' + path);
    if (type === 'directory' && !stat.isDirectory()) throw new Error('Directory grant requires a directory: ' + path);
  }
  function bind(path, dest, write) {
    const fd = openSync(path, 0x200000 | 0x20000); // Linux O_PATH | O_NOFOLLOW
    fds.push(fd);
    const stat = fstatSync(fd);
    if (stat.isSymbolicLink() || readlinkSync('/proc/self/fd/' + fd) !== path) throw new Error('Mount path changed: ' + path);
    checkGrantType(path, stat);
    if (!stat.isDirectory() && !stat.isFile() && path !== socket) throw new Error('Unsupported mount type: ' + path);
    args.push(write ? '--bind-fd' : '--ro-bind-fd', String(2 + fds.length), dest);
  }

  // Default to the Codex read-only host view. A minimal profile opts into
  // platform/runtime reads plus the workspace instead.
  if (action.sandbox.readBase !== 'minimal') root('/', false, true);
  else {
    const modules = dirname(dirname(runtime.piDir));
    const piRuntime = basename(modules) === 'node_modules' ? modules : runtime.piDir;
    for (const path of [...platform, source, piRuntime, dirname(process.execPath), join(runtime.agentDir, 'bin')]) {
      if (!existsSync(path)) continue;
      root(realpathSync(path), false);
    }
  }
  if (writable && action.sandbox.writableTemp !== false) {
    for (const path of new Set(['/tmp', tmpdir()])) if (existsSync(path)) root(realpathSync(path), true, true);
  }
  root(action.cwd, writable, true);
  for (const path of action.sandbox.read) root(path, false, true);
  for (const path of action.sandbox.write) root(path, writable, true);
  for (const grant of action.resources ?? []) {
    if (grant.path) grantRoot(grant.path, sandboxGrantAllowsWrite(grant, action.profile), grant.directory);
  }
  for (const grant of action.grants) {
    if (grant.path) grantRoot(grant.path, grant.kind === 'fs.write', action.directoryGrants.includes(grant.path));
  }

  // Defaults protect the control plane when a containing workspace is writable.
  // Explicit path grants can override defaults. User denies always win.
  const defaults = new Set([...controlNames.map(name => join(action.cwd, name)), ...gitMetadata(action.cwd), dirname(source), runtime.piDir,
    join(runtime.agentDir, 'sandbox-permissions'), join(runtime.agentDir, 'settings.json'), mountRegistry]);
  if (!roots.has('/')) {
    for (const path of platform) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) args.push('--symlink', readlinkSync(path), path);
    }
    if (!roots.has('/tmp')) args.push('--tmpfs', '/tmp');
  }
  const readOnlyDefaults = new Set([...defaults].map(path => policyPath(path)));
  const planned = new Set([...roots.keys(), ...readOnlyDefaults]);
  for (const rule of denies) if (rule.kind === 'fs.write') planned.add(rule.path);
  for (let path of [...planned].sort((a, b) => a.length - b.length)) {
    const parent = modeAt(path);
    const rule = roots.get(path);
    if (!rule && !parent) continue;
    const denied = denies.some(deny => inside(path, deny.path));
    const write = Boolean(rule?.write) && !denied;
    if (types.has(path)) checkGrantType(path, lstatSync(path));
    if (write === parent && !rule?.required) continue;
    if (parent && rule && !rule.required && !denied && !readOnlyDefaults.has(path)) continue;
    if (!rule) {
      path = reserve(path, !denied);
      if (!path) continue;
    }
    bind(path, path, write);
    mounted.set(path, write);
  }

  // Put namespace-owned devices and procfs above any host root mount.
  args.push('--dev', '/dev', '--proc', '/proc');
  if (socket) bind(socket, '/dev/pi-egress.sock', false);

  function reserve(path, optional = false) {
    const parent = dirname(path);
    if (!existsSync(parent)) {
      if (optional) return undefined;
      reserve(parent);
    }
    if (optional && !existsSync(path)) {
      try { accessSync(parent, constants.W_OK | constants.X_OK); }
      catch (error) {
        if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) return undefined;
        throw error;
      }
    }
    const fd = openSync(parent, 0x200000 | 0x20000);
    try {
      if (readlinkSync('/proc/self/fd/' + fd) !== parent) throw new Error('Mount path changed: ' + parent);
      const cleanup = guardDirectory(fd, [basename(path)], path === join(runtime.agentDir, 'settings.json'));
      cleanups.push(() => { try { cleanup(); } finally { closeSync(fd); } });
    } catch (error) { closeSync(fd); throw error; }
    return path;
  }
  for (const rule of denies.sort((a, b) => a.path.length - b.path.length)) {
    if (rule.kind !== 'fs.read') continue;
    let path = rule.path;
    if (modeAt(path) === undefined && ![...mounted.keys()].some(child => inside(child, path))) continue;
    if (denies.some(parent => parent.kind === 'fs.read' && parent.path !== path && inside(path, parent.path))) continue;
    if (path !== '/') path = reserve(path);
    if (lstatSync(path).isDirectory()) {
      args.push('--perms', '000', '--tmpfs', path, '--remount-ro', path);
    } else {
      fds.push(openSync('/dev/null', 'r'));
      args.push('--perms', '000', '--ro-bind-data', String(2 + fds.length), path);
    }
  }
  if (!mounted.get('/')) args.push('--remount-ro', '/');
  args.push('--chdir', action.runCwd ?? action.cwd, '--', '/usr/bin/python3', '-I', '-S', join(source, 'linux.py'), socket ? 'proxy' : 'off');
  return args;
}

export async function runSandbox(action, runtime, argv, options = {}) {
  options.signal?.throwIfAborted();
  if (options.timeout !== undefined && (!Number.isFinite(options.timeout) || options.timeout < 0)) throw new Error('Invalid timeout');
  const timeout = options.timeout ? AbortSignal.timeout(Math.min(2147483647, Math.ceil(options.timeout * 1000))) : undefined;
  const signal = AbortSignal.any([options.signal, timeout].filter(Boolean));
  const env = { HOME: action.profile === 'escalated' ? userHome : homeRoot, PATH: [join(source, 'bin'), ...toolPath(runtime)].join(':'),
    LANG: process.env.LANG || 'C.UTF-8', PI_OFFLINE: '1', PI_CODING_AGENT_DIR: runtime.agentDir };
  const fds = [], cleanups = [];
  let child, closeBroker;
  try {
    const command = action.profile === 'escalated' ? argv : ['/usr/bin/bwrap', ...mountPlan(action, runtime, options.socket, fds, cleanups), ...argv];
    const stdio = ['pipe', 'pipe', 'pipe', ...fds];
    if (options.broker) {
      env.PI_PERMIT_FD = String(stdio.length);
      stdio.push('pipe');
    }
    child = spawn(command[0], command.slice(1), { cwd: action.profile === 'escalated' ? action.runCwd ?? action.cwd : action.cwd, env, detached: true, stdio });
    if (options.broker) closeBroker = options.broker(child.stdio.at(-1), signal);
    return await new Promise((resolveExit, reject) => {
      const stop = () => {
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') reject(error); }
        }
      };
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      for (const [pipe, sink] of [[child.stdout, options.stdout], [child.stderr, options.stderr]]) {
        if (sink) pipe.on('data', chunk => sink(chunk, pipe));
        else pipe.resume();
      }
      child.stdin.on('error', error => { if (!['EPIPE', 'ECONNRESET'].includes(error.code)) reject(error); });
      child.stdin.end(options.input);
      child.once('error', reject);
      child.once('close', (code, killed) => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(signal.reason);
        else if (killed) reject(new Error('Sandbox terminated by ' + killed));
        else resolveExit(code);
      });
    });
  } finally {
    await closeBroker?.();
    let cleanupError;
    for (const cleanup of cleanups.reverse()) {
      try { cleanup(); } catch (error) { cleanupError ??= error; }
    }
    for (const fd of fds) {
      try { closeSync(fd); } catch (error) { cleanupError ??= error; }
    }
    if (cleanupError) throw cleanupError;
  }
}
