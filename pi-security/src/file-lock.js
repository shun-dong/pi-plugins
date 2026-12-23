import { openSync, closeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

export function lock(fd, flags) {
  const result = spawnSync('/usr/bin/flock', [flags, '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
  if (result.error) throw result.error;
  if (flags === '-nx' && result.status === 1) return false;
  if (result.status !== 0) throw new Error('Cannot lock file: ' + result.stderr);
  return true;
}
export function withFileLock(path, fn) {
  const fd = openSync(path, 'a+', 0o600);
  try { lock(fd, '-x'); return fn(); } finally { closeSync(fd); }
}
