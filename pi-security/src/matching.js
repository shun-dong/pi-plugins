import { createHash } from 'node:crypto';
import { basename, relative } from 'node:path';
import { Script } from 'node:vm';
import { commandLine, commandWord, isPattern, MAX_COMMAND, parseCommand, validPattern } from './notation.js';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Only the RegExp source is editable. Validate it on its own as well as in the
// full-match wrapper, and bound the evaluation time even for stored patterns.
const testPattern = new Script(String.raw`
  new RegExp(source, 'u');
  new RegExp('^(?:' + source + ')(?![\\s\\S])', 'u').test(command);
`);

export function describeRule(match) {
  // A pattern from a concrete request need not spell out the pinned program.
  const { command, binding } = match, name = binding.invocation ?? match.program;
  const bound = isPattern(command) && !command.startsWith('/' + name + ' ') ? [commandWord(name), '·'] : [];
  return { match, key: digest(match), label: [command, '·', ...bound, ...match.resources].join(' ') };
}

function inlineShell(invocation, path, argv) {
  const shell = [invocation, path].some(p => /^(?:ba|da|k|z|a)?sh$/.test(basename(p)));
  return shell && argv.some(v => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(v));
}

// Reject obvious inline shell patterns in the editor. Enforcement below uses
// the actual argv, not an attempt to analyze arbitrary regex syntax.
export function checkShellPattern({ program, commandRegex }, path = program) {
  if (commandRegex && inlineShell(program, path, commandRegex.split(' '))) throw new Error('Keep inline shell invocations literal');
}

export function withCommand(match, { program, argv, commandRegex }) {
  if (match.fields && argv && argv.length !== match.fields.length) throw new Error('Keep all native tool fields in order');
  const command = commandRegex === undefined ? commandLine(program, argv) : '/' + commandRegex + '/';
  const literalOnly = !match.fields && !!argv && inlineShell(program, match.program, argv);
  return describeRule({ ...match, command, literalOnly });
}

export function commandRule(action, labels) {
  const { tool, args, cwd, runCwd = cwd, baseProfile, profile, sandbox, deny, directoryGrants = [] } = action;
  const exec = tool === 'exec';
  const fields = exec ? [] : Object.keys(args).filter(k => !['content', 'edits', 'command'].includes(k) && typeof args[k] === 'string').sort();
  const fixed = exec ? action.stdinHash : Object.keys(args).sort().filter(k => !fields.includes(k)).map(k => [k, args[k]]);
  const policy = sandbox && { ...sandbox, network: { ...sandbox.network, mode: sandbox.network?.mode === 'allowlist' ? 'whitelist' : sandbox.network?.mode } };
  const binding = { policy: digest([baseProfile, profile, policy, deny, action.ambientKey]), subdir: cwd && relative(cwd, runCwd),
    input: digest([tool, fixed, fields]), directories: directoryGrants,
    ...(exec && { invocation: args.program, stamp: action.executable.stamp }) };
  return withCommand({ program: exec ? action.executable.path : tool, workspace: cwd, resources: labels, binding, ...(exec ? {} : { fields }) },
    exec ? { program: args.program, argv: args.argv } : { program: tool, argv: fields.map(k => args[k]) });
}

export function matchesCommand(saved, requested, global = false) {
  if (!saved?.binding || typeof saved.command !== 'string' || (!global && saved.workspace !== requested.workspace) ||
      saved.program !== requested.program || JSON.stringify(saved.resources) !== JSON.stringify(requested.resources) ||
      JSON.stringify(saved.binding) !== JSON.stringify(requested.binding)) return false;
  const { command } = requested;
  if (!isPattern(saved.command)) return saved.command === command;
  const source = saved.command.slice(1, -1);
  if (requested.literalOnly || command.length > MAX_COMMAND || !validPattern(source)) return false;
  try { return testPattern.runInNewContext({ source, command }, { timeout: 30 }); } catch { return false; }
}

export function editCommand(original, text, approving = false) {
  const match = original.match, name = match.binding.invocation ?? match.program;
  const command = parseCommand(text, { pinned: name });
  if (command.program !== name) throw new Error('Keep the program name fixed');
  if (match.literalOnly && command.commandRegex) throw new Error('Keep inline shell invocations literal');
  const next = withCommand(match, command);
  if (approving && !matchesCommand(next.match, match)) throw new Error('Rule does not match this request');
  return next;
}

// Authoring and permit -p both bind the exact same context as a future exec.
export function proposedRule(action, labels) {
  const { program, argv = [], commandRegex } = action.args;
  const base = commandRule({ ...action, tool: 'exec', stdinHash: digest(''), args: { program, argv } }, labels);
  if (commandRegex === undefined) return base;
  checkShellPattern(action.args, action.executable.path);
  return withCommand(base.match, action.args);
}
