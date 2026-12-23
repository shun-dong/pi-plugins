// bwrap needs a real mount point under a writable bind. Share temporary empty
// mount points across simultaneous pi instances, then remove only ours.
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { lock, withFileLock } from './file-lock.js';
import { join } from 'node:path';

export const mountRegistry = '/tmp/pi-sandbox-mounts-' + process.getuid();
export const controlNames = ['.git', '.agents', '.codex', '.aws'];

function identity(stat) { return stat.dev + '-' + stat.ino; }

export function guardDirectory(rootFd, names, jsonFile = false) {
  const registry = mountRegistry;
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  const stat = lstatSync(registry);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe mount registry');
  const base = join(registry, identity(fstatSync(rootFd, { bigint: true })));
  const record = base + '.json';
  const root = '/proc/self/fd/' + rootFd;
  const users = openSync(base + '.users', 'a+', 0o600);
  function exclusive(fn) {
    return withFileLock(base + '.lock', fn);
  }
  function read() {
    try { return Object.assign(Object.create(null), JSON.parse(readFileSync(record, 'utf8'))); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return Object.create(null); }
  }
  function save(data) {
    writeFileSync(record + '.new', JSON.stringify(data), { mode: 0o600 });
    renameSync(record + '.new', record);
  }
  try {
    exclusive(() => {
      lock(users, '-s');
      const data = read();
      for (const name of names) {
        const path = join(root, name);
        if (lstatSync(path, { throwIfNoEntry: false })) continue;
        if (jsonFile) writeFileSync(path, '{}', { flag: 'wx', mode: 0o600 });
        else mkdirSync(path, { mode: 0o700 });
        data[name] = identity(lstatSync(path, { bigint: true }));
        save(data);
      }
    });
  } catch (error) { closeSync(users); throw error; }
  return () => {
    try {
      exclusive(() => {
        if (!lock(users, '-nx')) return; // Another sandbox still uses the mounts.
        const data = read();
        for (const name of Object.keys(data)) {
          if (name === '.' || name === '..' || name.includes('/')) throw new Error('Invalid mount registry entry');
          const path = join(root, name);
          const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
          if (stat?.isDirectory() && identity(stat) === data[name]) {
            try { rmdirSync(path); }
            catch (error) { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
          }
          if (stat?.isFile() && identity(stat) === data[name] && stat.size === 2n && readFileSync(path, 'utf8') === '{}') unlinkSync(path);
          delete data[name];
        }
        save(data);
      });
    } finally { closeSync(users); }
  };
}
