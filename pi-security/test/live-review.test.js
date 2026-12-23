import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getAgentDir, ModelRuntime, ModelRegistry } from '@earendil-works/pi-coding-agent';
import { reviewAction } from '../src/reviewer.js';

test('live Codex reviewer assesses an explicitly requested directory listing', { skip: process.env.LIVE_CODEX_REVIEW !== '1' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-live-review-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const authPath = join(dir, 'auth.json');
  copyFileSync(join(getAgentDir(), 'auth.json'), authPath);
  const runtime = await ModelRuntime.create({ authPath,
    modelsPath: null, modelsStorePath: join(dir, 'models.json') });
  const message = { role: 'user', content: 'Please list the files in this temporary test directory. You may grant the command read access to this directory for the listing.', timestamp: Date.now() };
  const ctx = { modelRegistry: new ModelRegistry(runtime), sessionManager: { getBranch: () => [{ type: 'message', message }] } };
  try {
    const assessment = await reviewAction(ctx, { tool: 'exec', cwd: dir, args: { program: 'ls', argv: [] }, executable: { path: '/usr/bin/ls' }, grants: [{ kind: 'fs.read', path: dir }], delta: { kind: 'fs.read', path: dir }, profile: 'read-only' }, AbortSignal.timeout(35000));
    assert.equal(assessment.outcome, 'allow');
  } finally { await runtime.settleCredentialWrites(); }
});
