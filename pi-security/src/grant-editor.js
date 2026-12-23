// Human-authored grants. These editors return a draft; they never execute a
// command, open a broker channel, edit settings, or write a rule store.
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { resolveExecutable } from './broker.js';
import { executionPolicy } from './controller.js';
import { checkShellPattern, describeRule, editCommand, proposedRule, withCommand } from './matching.js';
import { commandHint, literalText, literalValue, parseCommand, singleLine } from './notation.js';
import { grantPathType, matchesResourceTarget, parseResource, permissionLabel, resourceRule } from './rules.js';

const resourceGuide = `  Read only     @file:/data/note.txt
  Read & write  file:/data/note.txt
  Connect       net:example.org:443
Folders include everything inside.`;
const hostMeaning = 'no sandbox; full access as your user';
const step = (previous, otherPart) => previous ? '' : otherPart ? ' (2/2)' : ' (1/2)';
const accessText = labels => labels.map(s => literalText(s === 'host access' ? 'host' : s)).join('\n');

function accessSet(gate, text, previous, ambient) {
  const lines = text.split('\n');
  if (lines.length > (ambient ? 1 : 32)) throw new Error(ambient ? 'Enter one resource' : 'Use at most 32 resources');
  const entries = new Map();
  for (const line of lines) {
    const word = literalValue(line);
    const delta = word === 'host' && !ambient ? { kind: 'unsandboxed' } : parseResource(word);
    if (gate.denies(delta)) throw new Error('Permission denied by rule');
    if (delta.kind === 'unsandboxed') {
      if (lines.length !== 1) throw new Error('Request host access alone');
      if (!gate.config.sandbox.allowUnsandboxedCommands || gate.config.sandbox.network.deny.length) throw new Error('Host access is disabled by policy');
    }
    const type = grantPathType(delta.path);
    if (delta.path && !type) throw new Error('Choose an existing regular file or directory at its canonical path');
    const directory = type === 'directory';
    if (delta.path && previous && (previous.resource?.path === delta.path || previous.match?.resources.some(s => s === 'file:' + delta.path || s === '@file:' + delta.path))) {
      const wasDirectory = previous.resource ? Boolean(previous.directory) : previous.match.binding.directories.includes(delta.path);
      if (wasDirectory !== directory) throw new Error('Path type changed; add a new grant to approve the new type');
    }
    entries.set(permissionLabel(delta), { delta, directory });
  }
  const labels = [...entries.keys()].sort(), targets = labels.map(k => entries.get(k));
  return { labels, targets, directories: targets.filter(r => r.directory).map(r => r.delta.path), host: labels.includes('host access') };
}
function recheck(access) {
  if (access.targets.some(({ delta, directory }) => delta.path && !matchesResourceTarget(delta, directory))) throw new Error('Resource changed; reopen grants');
}
export async function resourceGrant(ctx, gate, scope, previous) {
  const text = await ctx.ui.editor(`Sandbox access [${scope}]\nEnter one resource for ordinary tools:\n${resourceGuide}`,
    previous ? accessText([permissionLabel(previous.resource)]) : '');
  if (text === undefined) return;
  const [{ delta, directory }] = accessSet(gate, text, previous, true).targets;
  return resourceRule(delta, directory);
}

async function readAccess(ctx, gate, scope, previous, command) {
  const title = `Command access [${scope}]${step(previous, command)}`;
  const summary = command ? '\nCommand: ' + singleLine(command) : '';
  const text = await ctx.ui.editor(`${title}${summary}\nOnly for runs that request access.\nOne resource per line:\n${resourceGuide}\nhost alone: ${hostMeaning}.`,
    accessText(previous?.match.resources ?? []));
  if (text !== undefined) return accessSet(gate, text, previous, false);
}

async function readCommand(ctx, runtime, scope, previous, access, inline) {
  const m = previous?.match;
  const summary = access ? 'Access: ' + access.labels.map(label =>
    label === 'host access' ? `host (${hostMeaning})` : literalText(label)).join(', ') : '';
  const native = m && !m.binding.invocation;
  const hint = native ? `Fixed Pi tool: ${m.program}. Fields: ${m.fields.join(', ') || 'none'}.` : commandHint;
  const initial = m?.command ?? '';
  function parse(text, submit) {
    if (native) return editCommand(previous, text);
    const cmd = parseCommand(text, { fallback: m?.binding.invocation });
    const sameProgram = m && cmd.program === m.binding.invocation;
    if (!submit) {
      checkShellPattern(cmd, sameProgram ? m.program : cmd.program);
      return cmd;
    }
    // Merely changing arguments or scope must not re-pin a replaced executable.
    const executable = sameProgram ? { path: m.program, stamp: m.binding.stamp } :
      resolveExecutable(cmd.program, resolve(ctx.cwd, m?.binding.subdir ?? ''), runtime);
    checkShellPattern(cmd, executable.path);
    if (!m) return { args: cmd, executable, text };
    return withCommand({ ...m, program: executable.path,
      binding: { ...m.binding, invocation: cmd.program, stamp: executable.stamp } }, cmd);
  }
  if (inline) return inline({ initial, parse, summary, hint });
  const title = [`Command to match [${scope}]${step(previous, access)}`, summary, hint].filter(Boolean).join('\n');
  const text = await ctx.ui.editor(title, initial);
  if (text !== undefined) return parse(text, true);
}

export async function commandGrant(ctx, gate, runtime, scope, field, previous, inline) {
  const m = previous?.match;
  if (!m) {
    let command, access;
    if (field === 'command') {
      command = await readCommand(ctx, runtime, scope, undefined, undefined, inline);
      if (command) access = await readAccess(ctx, gate, scope, undefined, command.text);
    } else {
      access = await readAccess(ctx, gate, scope);
      if (access) command = await readCommand(ctx, runtime, scope, undefined, access, inline);
    }
    if (!command || !access) return;
    recheck(access);
    return proposedRule({ ...executionPolicy(gate, access.host), cwd: realpathSync(ctx.cwd), args: command.args,
      executable: command.executable, directoryGrants: access.directories }, access.labels);
  }
  if (field === 'command') return readCommand(ctx, runtime, scope, previous, { labels: m.resources }, inline);
  const access = await readAccess(ctx, gate, scope, previous, m.command);
  if (!access) return;
  if (access.host !== m.resources.includes('host access')) throw new Error('Add a new grant to switch between scoped and full host access');
  return describeRule({ ...m, resources: access.labels, binding: { ...m.binding, directories: access.directories } });
}
