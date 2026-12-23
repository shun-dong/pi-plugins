import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Type } from 'typebox';
import { Text } from '@earendil-works/pi-tui';
import { createBashToolDefinition, createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
  createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, getPackageDir, getAgentDir,
  withFileMutationQueue } from '@earendil-works/pi-coding-agent';
import { settings } from './config.js';
import { Gateway } from './gateway.js';
import { registerMenus } from './menus.js';
import { mountStatus } from './status.js';
import { runtimeUpdates, updateType } from './updates.js';
import { singleLine } from './notation.js';
import { ExecutionController } from './controller.js';

const native = { read: createReadToolDefinition, write: createWriteToolDefinition, edit: createEditToolDefinition,
  ls: createLsToolDefinition, grep: createGrepToolDefinition, find: createFindToolDefinition };
const worker = join(dirname(fileURLToPath(import.meta.url)), 'file-worker.js');
const scopes = Type.Optional(Type.Union([Type.Literal('use_default'), Type.Literal('require_escalated')], {
  description: 'Default to the sandbox. Prefer additional_permissions for a path or network endpoint. require_escalated requests the full access of the current OS user.',
}));

function secured(definition, execute) {
  const base = { ...definition, execute, defaultActive: false };
  return { base, extended: { ...base, parameters: Type.Object({ ...definition.parameters.properties,
    sandbox_permissions: scopes,
    additional_permissions: Type.Optional(Type.Array(Type.Union([
      Type.Object({
        kind: Type.Union([Type.Literal('fs.read'), Type.Literal('fs.write')]),
        path: Type.String({ description: 'Existing canonical absolute path' }),
      }, { additionalProperties: false }),
      Type.Object({
        kind: Type.Literal('net.connect'),
        host: Type.String({ description: 'Exact hostname or IPv4 address (no URL or wildcard)' }),
        port: Type.Integer({ minimum: 1, maximum: 65535 }),
      }, { additionalProperties: false }),
    ]), { description: 'Request only the file paths or HTTP/CONNECT endpoints needed for this call. Network requests honor net off and explicit deny rules.' })),
    justification: Type.Optional(Type.String({ description: 'Reason for requesting broader permissions.' })),
  }) } };
}

function globalSettings(dir) {
  try { return JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

export default function extension(pi) {
  const runtime = { piDir: realpathSync(getPackageDir()), agentDir: getAgentDir() };
  // Use pi's path expansion for the host-side mutation queue; the worker resolves its own inputs.
  const paths = () => import(pathToFileURL(join(runtime.piDir, 'dist/core/tools/path-utils.js')).href);
  let gate, controller, refreshStatus;
  const tools = [];
  let publishedCeiling;
  function publishTools(hostAllowed = true) {
    if (publishedCeiling === hostAllowed) return;
    for (const { base, extended } of tools) {
      if (!extended) {
        const resources = '@file:/path (read), file:/path (read/write), net:host[:port]' +
          (hostAllowed ? ', or host alone for full OS-user access.' : '.');
        const hint = 'When policy permits, request extra access with permit [--reason TEXT] RESOURCE... -- PROGRAM [ARG...]. Only the child receives extra access. To request a reusable command grant without running anything, use permit [--reason TEXT] RESOURCE... -p RULE. Pass one shell-quoted exact command or /whole-command regex/ starting with a literal program; empty stdin. Auto grants are Session only. Resources: ' + resources;
        pi.registerTool({ ...base, description: base.description + ' Bash starts in the default sandbox. ' + hint });
      } else if (!hostAllowed) {
        const { sandbox_permissions, ...properties } = extended.parameters.properties;
        pi.registerTool({ ...extended, parameters: Type.Object(properties) });
      } else pi.registerTool(extended);
    }
    publishedCeiling = hostAllowed;
  }
  function gateway() {
    if (!gate) throw new Error('Security settings unavailable');
    return gate;
  }
  pi.registerMessageRenderer(updateType, (message, { outputPad }, theme) => typeof message.content === 'string'
    ? new Text(theme.fg('muted', singleLine(message.content)), outputPad, 0) : undefined);
  pi.on('session_start', (_event, ctx) => {
    gate?.invalidate();
    gate = controller = refreshStatus = undefined;
    try {
      const raw = globalSettings(runtime.agentDir);
      const next = new Gateway(runtime.agentDir, realpathSync(ctx.cwd), settings(raw['pi-sandbox-permissions'], raw['pi-security']), ctx.sessionManager);
      next.onUpdate = runtimeUpdates(pi, ctx, () => gate === next);
      controller = new ExecutionController(next, runtime);
      publishTools(next.config.sandbox.allowUnsandboxedCommands);
      gate = next;
    } finally {
      // On failure the tools stay closed and the widget reports unavailable.
      refreshStatus = mountStatus(ctx, gate);
    }
  });
  pi.on('session_shutdown', () => { gate?.invalidate(); gate = controller = refreshStatus = undefined; });
  pi.on('turn_start', () => gate?.resetReviewTurn());

  const bash = createBashToolDefinition(process.cwd(), { exposeSessionEnvironment: false });
  tools.push({ base: { ...bash, defaultActive: false,
    parameters: Type.Object(bash.parameters.properties, { additionalProperties: false }),
    async execute(id, { command, timeout, ...unknown }, signal, update, ctx) {
      gateway();
      if (Object.keys(unknown).length) throw new Error('Bash accepts command and timeout only; use permit for additional access');
      const shell = pi.getSettings().shellPath || '/bin/bash';
      const tool = createBashToolDefinition(ctx.cwd, {
        exposeSessionEnvironment: false, commandPrefix: pi.getSettings().shellCommandPrefix,
        operations: { async exec(finalCommand, cwd, options) {
          const action = { id, cwd, tool: 'bash', args: { command: finalCommand }, shell };
          const exitCode = await controller.execute(ctx, action, {}, [shell, '-c', finalCommand],
            { ...options, stdout: options.onData, stderr: options.onData });
          return { exitCode };
        } },
      });
      return tool.execute(id, { command, timeout }, signal, update, ctx);
    } } });

  for (const [name, factory] of Object.entries(native)) {
    const definition = secured(factory(process.cwd()), async (id, { sandbox_permissions, additional_permissions, justification, ...args }, signal, _update, ctx) => {
      const state = gateway();
      const runner = controller;
      const pending = AbortSignal.any([state.controller.signal, signal].filter(Boolean));
      const cwd = realpathSync(ctx.cwd);
      const action = { id, cwd, tool: name, args };
      const execute = async () => {
        const output = [], errors = [];
        const exit = await runner.execute(ctx, action, { sandbox_permissions, additional_permissions, justification },
          [process.execPath, worker, runtime.piDir], { signal: pending, input: JSON.stringify({ id, tool: name, args }),
            stdout: data => output.push(data), stderr: data => errors.push(data) });
        if (exit !== 0) throw new Error(Buffer.concat(errors).toString().trim() || 'File worker exited ' + exit);
        return JSON.parse(Buffer.concat(output).toString());
      };
      if (!['write', 'edit'].includes(name)) return execute();
      const { resolveToCwd } = await paths();
      return withFileMutationQueue(resolveToCwd(args.path, cwd), execute);
    });
    tools.push(definition);
  }

  publishTools();
  registerMenus(pi, { gateway: () => gate, runtime, status: () => refreshStatus?.(), network: mode => controller.setNetwork(mode) });
}
