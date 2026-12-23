import { isAbsolute, resolve } from 'node:path';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { networkMode } from './network.js';

function object(value, keys, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid ' + name);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new Error('Unknown ' + name + '.' + key);
}
function choice(value, values) {
  if (!values.includes(value)) throw new Error('Expected one of ' + values.join(', '));
  return value;
}
function list(value, parse) {
  if (!Array.isArray(value)) throw new Error('Expected an array');
  return value.map(parse);
}
function absolute(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new Error('Expected an absolute path');
  return resolve(path);
}
export function destination(host, port) {
  if (typeof host !== 'string' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid network destination');
  host = host.toLowerCase().replace(/\.$/, '');
  if (isIP(host) === 6) throw new Error('The network proxy currently supports IPv4 destinations');
  if (!isIP(host) && (host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) throw new Error('Invalid hostname');
  host = domainToASCII(host); // Match the proxy URL parser's canonical IPv4 spelling.
  if (!host) throw new Error('Invalid hostname');
  return { kind: 'net.connect', host, port };
}
export function permission(value) {
  switch (value?.kind) {
    case 'fs.read': case 'fs.write':
      object(value, ['kind', 'path'], 'filesystem permission');
      return { kind: value.kind, path: absolute(value.path) };
    case 'net.connect':
      object(value, ['kind', 'host', 'port'], 'network permission');
      return destination(value.host, value.port);
    case 'unsandboxed':
      object(value, ['kind'], 'unsandboxed permission');
      return { kind: 'unsandboxed' };
    default: throw new Error('Unknown permission kind');
  }
}
export const reviewers = ['codex', 'jev', 'self'];
const defaultHosts = [
  'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'crates.io', 'index.crates.io', 'static.crates.io',
  'arxiv.org', 'export.arxiv.org', 'api.crossref.org', 'api.openalex.org',
];
export function settings(input = {}, legacy = {}) {
  object(input, ['permission', 'sandbox', 'readableRoots', 'writableRoots', 'network'], 'pi-sandbox-permissions');
  if (input.network !== undefined && typeof input.network !== 'boolean') throw new Error('Invalid legacy network setting');
  if (legacy.security || input.network === true) throw new Error('Migrate legacy custom rules or open network access to permission and sandbox.network first');
  const p = input.permission ?? {}, s = input.sandbox ?? {}, fs = s.filesystem ?? {}, net = s.network ?? {};
  object(p, ['defaultMode', 'reviewer', 'allow', 'deny'], 'permission');
  object(s, ['defaultMode', 'allowUnsandboxedCommands', 'filesystem', 'network'], 'sandbox');
  object(fs, ['readBase', 'writableTemp', 'additionalReadPaths', 'additionalWritePaths'], 'filesystem');
  object(net, ['mode', 'allow', 'deny', 'unknown'], 'network');
  const endpoint = item => {
    object(item, ['host', 'port'], 'network destination');
    return destination(item.host, item.port);
  };
  const mode = networkMode(net.mode ?? (input.network === false ? 'off' : 'whitelist'));
  if (net.unknown !== undefined) choice(net.unknown, ['ask', 'deny']); // Legacy proxy setting.
  return {
    permission: {
      mode: choice(p.defaultMode ?? (['read-only', 'default'].includes(legacy.profile) ? 'manual' : 'auto'), ['manual', 'auto', 'deny']),
      reviewer: choice(p.reviewer ?? 'codex', reviewers),
      allow: list(p.allow ?? [], permission), deny: list(p.deny ?? [], permission),
    },
    sandbox: {
      mode: choice(s.defaultMode ?? (legacy.profile === 'read-only' ? 'read-only' : 'workspace-write'), ['workspace-write', 'read-only']),
      allowUnsandboxedCommands: choice(s.allowUnsandboxedCommands ?? true, [false, true]),
      readBase: choice(fs.readBase ?? 'root', ['root', 'minimal']),
      writableTemp: choice(fs.writableTemp ?? true, [true, false]),
      read: list(fs.additionalReadPaths ?? input.readableRoots ?? [], absolute),
      write: list(fs.additionalWritePaths ?? input.writableRoots ?? [], absolute),
      network: { mode,
        allow: list(net.allow ?? (net.mode === 'proxy' ? [] : defaultHosts.map(host => ({ host, port: 443 }))), endpoint), deny: list(net.deny ?? [], endpoint) },
    },
  };
}
