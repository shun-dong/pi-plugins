import test from 'node:test';
import assert from 'node:assert/strict';
import { commandRule, editCommand, matchesCommand, proposedRule } from '../src/matching.js';
import { commandLine, parseCommand, quotedPattern } from '../src/notation.js';

const action = { tool: 'exec', cwd: '/work', executable: { path: '/bin/git', stamp: 'git-id' }, profile: 'workspace-write', stdinHash: 'empty' };
const request = (argv, patch = {}, resources = ['file:/work/.git']) => commandRule({ ...action, args: { program: 'git', argv }, ...patch }, resources);
const sample = request(['commit', '-m', 'fix docs']);

test('canonical one-line commands preserve boundaries, including quotes, empty words, slashes and control characters', () => {
  const argv = ['', ' ', 'first\nsecond', 'first\\nsecond', 'two words', '"', '"\\"', 'a\\"b', '\\u0022', 'a\t', '/etc/', '/', '"a"b"',
    '&&', '*', '$(pwd)', '$HOME', '界🧪', 'literal', '\x1b[31m', 'a\u202eb\u009bc', '\u2028', 'a\u00a0b', '/last/'];
  for (const program of ['git', '/usr/bin/git', 'path with spaces/command']) {
    const line = commandLine(program, argv);
    assert.doesNotMatch(line, /[\t\n\x1b\u202e\u2028\u009b]/);
    assert.deepEqual(parseCommand(line), { program, argv });
  }
  assert.equal(commandLine('git', ['-m', 'a "b"']), 'git -m "a \\u0022b\\u0022"');
  assert.equal(sample.match.command, 'git commit -m "fix docs"');
  assert.notDeepEqual(parseCommand('git commit -m fix docs'), parseCommand(sample.match.command));
  assert.deepEqual(parseCommand('cat "x" ""'), { program: 'cat', argv: ['x', ''] });
  assert.deepEqual(parseCommand('cat'), { program: 'cat', argv: [] });
  assert.deepEqual(parseCommand('/usr/bin/cat /etc/hosts'), { program: '/usr/bin/cat', argv: ['/etc/hosts'] });
  assert.deepEqual(parseCommand('/^latexmk\\.exe imrn[0-9]+\\.tex$/').program, 'latexmk.exe');
  for (const regex of ['/git(?: status)?/', String.raw`/^git\s+status$/`]) assert.equal(parseCommand(regex).program, 'git');
  for (const text of ['', '""', 'git "invalid', 'git "x"y', 'git\nfoo', 'cat "\\u0000"', '/git [/', '//', '/(git|sh) .*/',
    '/.*/', '/git ' + 'x'.repeat(1024) + '/', 'git' + ' a'.repeat(257)]) assert.throws(() => parseCommand(text), text);
});

test('quotes generalize one argument only, and the full expression can vary argument count', () => {
  const expr = quotedPattern('git', ['commit', '-m', 'fix docs']);
  assert.equal(expr, '/git commit -m "[^"]*"/');
  assert.equal(quotedPattern('tool.exe', ['a+b', 'a b']), '/tool\\.exe a\\+b "[^"]*"/');
  const quoted = editCommand(sample, expr, true);
  const accepts = (rule, ...messages) => matchesCommand(rule.match, request(['commit', '-m', ...messages]).match);
  for (const x of ['修正 标题', 'fix "quotes"', 'x\ny', '', 'a\\b']) assert.ok(accepts(quoted, x), x);
  assert.ok(!accepts(quoted, 'one')); assert.ok(!accepts(quoted, 'fix', 'docs')); assert.ok(!accepts(quoted, 'x y', '--amend'));
  const repeated = editCommand(sample, String.raw`/git commit(?: -m (?:"[^"]*"|\S+))+/`, true);
  assert.ok(accepts(repeated, 'short')); assert.ok(accepts(repeated, 'some words', '-m', 'single', '-m', 'more words'));
  assert.ok(!accepts(repeated, 'two', 'words')); assert.ok(!accepts(repeated, 'short', '--amend'));
  assert.ok(!matchesCommand(repeated.match, request(['commit']).match));
  assert.throws(() => editCommand(sample, '/git add .*/', true), /does not match/);
  assert.throws(() => editCommand(sample, 'git commit -m fix docs', true), /does not match/);
  assert.throws(() => editCommand(sample, 'git commit -m "fix docs"\n', true));
  assert.equal(editCommand(sample, sample.match.command, true).key, sample.key);
  assert.equal(JSON.stringify(repeated).includes('fix docs'), false);
});

test('a whole-line regex cannot change independent bindings or cover shell evaluation, malformed or over-budget matches', () => {
  const any = editCommand(sample, '/.*/', true);
  for (const patch of [{ cwd: '/other' }, { runCwd: '/work/x' }, { args: { program: '/bin/git', argv: ['x'] } },
    { executable: { ...action.executable, stamp: 'new' } }, { executable: { ...action.executable, path: '/bin/notgit' } },
    { stdinHash: 'changed' }, { profile: 'read-only' }, { ambientKey: 'new' }, { directoryGrants: ['/work/.git'] }]) {
    assert.ok(!matchesCommand(any.match, request([], patch).match));
  }
  assert.ok(!matchesCommand(any.match, request([], {}, ['file:/work/.git', 'net:test.org:443']).match));
  assert.ok(!matchesCommand(any.match, request(['x'.repeat(16384)]).match));
  for (const commandRegex of ['[', '', 'a'.repeat(1050), 'git (a+)+']) {
    assert.ok(!matchesCommand({ ...any.match, command: `/${commandRegex}/` }, request(['a'.repeat(3000) + '!']).match));
  }
  const shell = argv => request([], { executable: { path: '/bin/bash', stamp: 'bash-id' }, args: { program: 'bash', argv } });
  const evalCode = shell(['-lc', 'echo hi']);
  assert.throws(() => editCommand(evalCode, '/bash .*/', true), /literal/);
  assert.ok(!matchesCommand(editCommand(shell(['-v']), '/bash .*/', true).match, evalCode.match));
  assert.throws(() => proposedRule({ ...action, args: parseCommand('/sh -c .*/') }, []), /literal/);
});
