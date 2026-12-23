import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { singleLine } from './notation.js';
import { withFileLock } from './file-lock.js';
import { permission, destination } from './config.js';
import { describeRule, digest as hash } from './matching.js';

export function sandboxGrantAllowsWrite(grant, profile) {
  return grant.kind === 'fs.write' && profile === 'workspace-write';
}

export function permissionLabel(delta) {
  if (delta.kind === 'unsandboxed') return 'host access';
  if (delta.kind === 'net.connect') return 'net:' + delta.host + ':' + delta.port;
  return (delta.kind === 'fs.read' ? '@file:' : 'file:') + delta.path;
}

export function parseResource(text) {
  if (text.startsWith('file:') || text.startsWith('@file:')) {
    const path = text.slice(text.indexOf(':') + 1);
    const delta = permission({ kind: text.startsWith('@') ? 'fs.read' : 'fs.write', path });
    if (path !== delta.path) throw new Error('Enter a canonical absolute path');
    return delta;
  }
  const net = /^net:([^:\s]+)(?::([0-9]+))?$/.exec(text);
  if (net) return destination(net[1], Number(net[2] ?? 443));
  throw new Error('Use file:/path, @file:/path or net:host[:port]');
}

// Unmarked filesystem records, including pre-directory snapshots, are file-only.
// Never infer the stored type by inspecting the path when loading permissions.
export function resourceRule(value, directory = false) {
  const resource = permission(value);
  if (resource.kind === 'unsandboxed') throw new Error('Host access requires a tool-specific approval');
  if (typeof directory !== 'boolean' || (directory && !resource.path)) throw new Error('Invalid directory grant');
  if (directory) return { resource, directory, key: hash(['directory', resource]), label: permissionLabel(resource) + ' (directory and descendants)' };
  return { resource, key: hash(['resource', resource]), label: permissionLabel(resource) };
}

export function grantPathType(path) {
  if (!path) return;
  try {
    if (realpathSync(path) !== path) return;
    const stat = lstatSync(path);
    if (stat.isFile()) return 'file';
    if (stat.isDirectory()) return 'directory';
  } catch { /* Missing or inaccessible paths cannot expand the sandbox. */ }
}

export function directoryGrantPaths(grants) {
  return grants.filter(g => grantPathType(g.path) === 'directory').map(g => g.path);
}

export function matchesResourceTarget(grant, directory = false) {
  return grant.kind === 'net.connect' || grantPathType(grant.path) === (directory ? 'directory' : 'file');
}

// A scope is one atomic snapshot. Expand can persist several resources or none.
class Store {
  snapshot() { return new Map(this.list().map(r => [r.key, r])); }
  save(rule) { return this.saveAll([rule]); }
  saveAll(rules) {
    return this.locked(() => {
      const rows = this.snapshot(), added = [];
      for (const rule of rules) {
        if (!rows.has(rule.key)) added.push(rule);
        rows.set(rule.key, rule);
      }
      this.commit(rows);
      return added;
    });
  }
  // Unlike saving an approval, editing must not overwrite another entry.
  change(previous, next) {
    this.locked(() => {
      const rows = this.snapshot();
      if (previous && !rows.delete(previous.key)) throw new Error('Grant changed; reopen permissions');
      if (next && rows.has(next.key)) throw new Error('A matching grant already exists');
      if (next) rows.set(next.key, next);
      this.commit(rows);
    });
  }
}
class MemoryRuleStore extends Store {
  rules = new Map();
  list() { return [...this.rules.values()]; }
  locked(fn) { return fn(); }
  commit(rows) { this.rules = rows; }
}

// Lock the affected scopes in one order. Check all sources and destinations
// before writing, including destinations being vacated in this same batch.
export function moveGrants(moves) {
  const slots = new Map();
  function slot(store) {
    const id = store.dir ?? store; // Two handles on one directory share a lock.
    if (!slots.has(id)) slots.set(id, { store });
    return slots.get(id);
  }
  const changes = moves.map(({ from, previous, to, next }) => ({ from: slot(from), previous, to: slot(to), next }));
  const states = [...slots.values()].sort((a, b) => {
    const x = a.store.dir ?? '', y = b.store.dir ?? '';
    return x < y ? -1 : x > y ? 1 : 0;
  });
  function apply() {
    for (const s of states) s.current = s.store.snapshot();
    for (const { from, previous } of changes) {
      from.removed ??= new Map(from.current);
      if (!from.removed.delete(previous.key)) throw new Error('Grant changed; reopen permissions');
    }
    for (const { to, next } of changes) {
      to.added ??= new Map(to.removed ?? to.current);
      if (to.added.has(next.key)) throw new Error('A matching grant already exists in the selected scope');
      to.added.set(next.key, next);
    }
    // Drop every source before publishing destinations. Even a host crash
    // between snapshots must not leave an unintended second copy.
    const undo = [];
    try {
      for (const phase of ['removed', 'added']) for (const s of states) {
        if (!s[phase]) continue;
        s.store.commit(s[phase]);
        undo.push([s.store, s.current]);
        s.current = s[phase];
      }
    } catch (error) {
      // Undo additions before restoring sources. Stop if a rollback itself fails.
      for (const [store, rows] of undo.reverse()) store.commit(rows);
      throw error;
    }
  }
  const locked = i => i === states.length ? apply() : states[i].store.locked(() => locked(i + 1));
  locked(0);
}

export function moveGrant(from, previous, to, next) {
  if (from === to || (from.dir && from.dir === to.dir)) return from.change(previous, next);
  moveGrants([{ from, previous, to, next }]);
}

export class RuleStore extends Store {
  constructor(agentDir, scope) { super(); this.dir = join(agentDir, 'sandbox-permissions', hash(scope)); }
  static forSession(agentDir, cwd, manager) {
    const file = manager?.getSessionFile();
    if (!file) return new MemoryRuleStore();
    return new RuleStore(agentDir, [cwd, manager.getSessionId(), resolve(file)]);
  }
  list() {
    let rows;
    try { rows = JSON.parse(readFileSync(join(this.dir, 'rules.json'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    // Unknown entries must not become grants, even if their labels look like commands.
    return rows.flatMap(({ resource, directory, match }) => {
      if (resource && !match) return [resourceRule(resource, directory)];
      if (!resource && match?.binding && typeof match.command === 'string' && match.command && singleLine(match.command) === match.command) {
        return [describeRule(match)];
      }
      return [];
    });
  }
  locked(fn) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    return withFileLock(join(this.dir, '.lock'), fn);
  }
  commit(rows) {
    const tmp = join(this.dir, randomUUID());
    const data = [...rows.values()].map(r => r.match ? { match: r.match } : { resource: r.resource, directory: r.directory });
    writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    try { renameSync(tmp, join(this.dir, 'rules.json')); } catch (error) { unlinkSync(tmp); throw error; }
  }
}
