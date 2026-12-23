import { directoryGrantPaths, matchesResourceTarget, permissionLabel, resourceRule, RuleStore, sandboxGrantAllowsWrite } from './rules.js';
import { bindReviewer } from './reviewer.js';
import { allowsEndpoint } from './network.js';
import { commandRule, describeRule, matchesCommand, proposedRule } from './matching.js';
import { pickApproval } from './panel.js';
import { printable } from './notation.js';
import { resolveExecutable } from './broker.js';
import { grantChanges } from './updates.js';

export const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
class ReviewBlock extends Error {
  constructor(message, auditSource, options) {
    super(message, options);
    this.auditSource = auditSource;
  }
}

// Descendant exceptions are enforced on the actual mounts of an approved parent.
function conflicts(rule, delta) {
  if (delta.kind === 'unsandboxed' || same(rule, delta)) return true;
  if (!rule.path || !delta.path || (rule.kind === 'fs.write' && delta.kind === 'fs.read')) return false;
  const contains = (parent, path) => path === parent || path.startsWith(parent === '/' ? '/' : parent + '/');
  return contains(rule.path, delta.path);
}

export class Gateway {
  onUpdate = () => {};
  constructor(agentDir, cwd, config, sessionManager) {
    this.cwd = cwd;
    this.config = config;
    this.permissionMode = config.permission.mode === 'deny' ? 'manual' : config.permission.mode;
    this.reviewer = config.permission.reviewer;
    this.profile = config.sandbox.mode;
    this.networkMode = config.sandbox.network.mode;
    this.rules = new RuleStore(agentDir, cwd);
    this.global = new RuleStore(agentDir, ['global']);
    this.controller = new AbortController();
    this.elevated = new AbortController();
    this.session = RuleStore.forSession(agentDir, cwd, sessionManager);
    this.escalation = config.permission.mode !== 'deny';
    this.audit = [];
    this.resetReviewTurn();
  }
  get approval() { return this.escalation ? this.permissionMode : 'deny'; }
  resetReviewTurn() {
    this.reviewTurn = [];
  }
  revokeElevation() {
    this.elevated.abort(new Error('Permissions changed; request the action again'));
    this.elevated = new AbortController();
  }
  invalidate() {
    this.revokeElevation();
    this.controller.abort(new Error('Permissions changed; request the action again'));
    this.controller = new AbortController();
  }
  denies(delta) {
    return this.config.permission.deny.some(item => conflicts(item, delta)) ||
      (delta.kind === 'net.connect' && this.config.sandbox.network.deny.some(item => same(item, delta)));
  }
  stores() { return { Session: this.session, Project: this.rules, Global: this.global }; }
  resources() {
    return Object.values(this.stores()).flatMap(store => store.list()).map(rule => this.effectiveResource(rule)).filter(Boolean);
  }
  effectiveResource({ resource, directory }) {
    if (!resource) return;
    if (this.denies(resource)) {
      if (resource.kind !== 'fs.write') return;
      resource = { kind: 'fs.read', path: resource.path };
      if (this.denies(resource)) return;
    }
    return directory ? { ...resource, directory: true } : resource;
  }
  async authorize(ctx, action, extra, reason, signal, runtime) {
    const grants = Array.isArray(extra) ? extra : [extra];
    const current = AbortSignal.any([this.controller.signal, this.elevated.signal, signal].filter(Boolean));
    current.throwIfAborted();
    const labels = grants.map(permissionLabel);
    const directoryGrants = action.directoryGrants ?? directoryGrantPaths(grants);
    const request = { ...action, directoryGrants, grants, ...(grants.length === 1 && { delta: grants[0] }), justification: reason };
    let source;
    try {
      if (!this.escalation) throw new Error('Elevation requests are disabled (approval deny)');
      for (const delta of grants) {
        if (this.denies(delta) || (delta.kind === 'unsandboxed' && this.config.sandbox.network.deny.length)) throw new Error('Permission denied by rule');
        if (delta.kind === 'net.connect' && this.networkMode === 'off') throw new Error('Sandbox network is off');
        if (delta.kind === 'unsandboxed' && !this.config.sandbox.allowUnsandboxedCommands) throw new Error('Unsandboxed execution is disabled');
      }
      // Permission to execute (even via configuration) is never permission to
      // save a reusable rule. This path has no launcher or ambient alternative.
      if (action.tool === 'grant') {
        const { scope, reviewer } = await this.approveGrant(ctx, request, labels, current, runtime);
        source = reviewer + ' · command grant [' + scope + ']';
        return scope;
      }
      const rule = commandRule(request, labels);
      const stores = Object.entries(this.stores()).map(([scope, store]) => [scope, store.list()]);
      const sources = grants.map(delta => {
        if (this.config.permission.allow.some(item => same(item, delta))) return 'configured rule';
        const net = delta.kind === 'net.connect';
        if (net && allowsEndpoint(this.networkMode, this.config.sandbox.network.allow, delta)) return 'sandbox ' + this.networkMode;
        const directory = directoryGrants.includes(delta.path);
        const pathMatches = delta.path && matchesResourceTarget(delta, directory);
        for (const [scope, rows] of stores) if (rows.some(r => {
          const resource = this.effectiveResource(r);
          return net ? same(resource, delta) : pathMatches && Boolean(r.directory) === directory && resource?.path === delta.path &&
            (delta.kind === 'fs.read' || sandboxGrantAllowsWrite(resource, action.profile));
        })) return scope.toLowerCase() + ' resource grant';
      });
      if (sources.every(Boolean)) source = [...new Set(sources)].join(' + ');
      else {
        const stored = stores.find(([scope, rows]) => rows.some(r => matchesCommand(r.match, rule.match, scope === 'Global')));
        source = stored ? stored[0].toLowerCase() + ' command grant' : await this.approve(ctx, request, rule, current);
      }
      current.throwIfAborted();
    } catch (error) {
      if (error instanceof ReviewBlock) source = error.auditSource;
      throw error;
    } finally {
      this.audit.push(JSON.stringify([action.tool, action.executable?.path, labels]) + ' · ' + (source ?? 'blocked'));
      if (this.audit.length > 100) this.audit.shift();
    }
  }
  async approveGrant(ctx, action, labels, signal, runtime) {
    const { grants, directoryGrants } = action;
    const rule = proposedRule(action, labels);
    const validTargets = () => grants.every(g => g.kind === 'unsandboxed' || matchesResourceTarget(g, directoryGrants.includes(g.path)));
    if (!validTargets()) throw new Error('Choose an existing regular file or directory at its canonical path');
    const { command } = rule.match;
    let scope, reviewer;
    if (this.permissionMode === 'auto') {
      scope = 'Session';
      reviewer = await this.review(ctx, { ...action, operation: 'save_command_grant', scope, command,
        reusable: true, execute: false, stdin: 'empty' }, signal);
    } else {
      if (!ctx.hasUI) throw new Error('User approval required');
      const details = ['Save a reusable command grant. No command will run now.', 'Rule: ' + command,
        'Requested access: ' + labels.join(', '), 'Executable: ' + action.executable.path,
        'Workspace: ' + action.cwd, 'Working directory: ' + action.runCwd, 'Future calls require empty stdin.',
        directoryGrants.length && 'Directory access includes descendants: ' + JSON.stringify(directoryGrants),
        action.profile === 'escalated' && 'Host access: full OS-user access outside the sandbox.',
        'Reason: ' + JSON.stringify(action.justification), 'Originating Bash command (not user authorization): ' + JSON.stringify(action.origin?.command),
      ].filter(Boolean).join('\n');
      const choice = await pickApproval(ctx, 'Save command grant', details, rule, false, signal, true);
      signal.throwIfAborted();
      if (choice?.action !== 'Remember command') throw new Error('User denied the action');
      scope = choice.scope;
      reviewer = 'user';
    }
    signal.throwIfAborted();
    if (!validTargets()) throw new Error('Requested resource changed; request the action again');
    if (!same(action.executable, resolveExecutable(action.args.program, action.runCwd, runtime))) {
      throw new Error('Executable changed; request the grant again');
    }
    this.remember(rule, scope);
    return { scope, reviewer };
  }
  remember(rule, scope) {
    const stored = scope === 'Global' ? describeRule({ ...rule.match, workspace: null }) : rule;
    const added = this.stores()[scope].save(stored);
    if (added.length) this.onUpdate(grantChanges([[null, { source: scope, rule: stored }]]));
  }
  async review(ctx, request, signal) {
    const turn = this.reviewTurn;
    if ((turn.length >= 3 && turn.slice(-3).every(Boolean)) || turn.filter(Boolean).length >= 10) {
      throw new Error('Too many automatic review denials this turn. Ask the user for explicit approval before retrying.');
    }
    let source = this.reviewer, verdict;
    try {
      const review = bindReviewer(ctx, this.reviewer);
      source = review.source;
      verdict = await review.run(request, signal);
      if (!['allow', 'deny'].includes(verdict?.outcome)) throw new Error('Invalid review verdict');
    } catch (cause) {
      signal.throwIfAborted(); // A cancelled or revoked call is not a reviewer failure.
      const reason = cause?.message || (typeof cause === 'string' && cause) || 'No reason provided by the reviewer';
      throw new ReviewBlock('Automatic review failed: ' + printable(String(reason)), source + ' · error', { cause });
    }
    signal.throwIfAborted();
    turn.push(verdict.outcome === 'deny');
    if (turn.length > 50) turn.shift();
    if (verdict.outcome === 'deny') {
      throw new ReviewBlock(`Reviewer denied: ${verdict.rationale} (risk: ${verdict.risk}, user authorization: ${verdict.authorization}). Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk.`, source + ' · denied');
    }
    return source;
  }
  async approve(ctx, request, rule, signal) {
    if (this.permissionMode === 'auto') return this.review(ctx, request, signal);
    if (!ctx.hasUI) throw new Error('User approval required');
    const directory = delta => request.directoryGrants.includes(delta.path);
    const canExpand = () => request.grants.every(delta => matchesResourceTarget(delta, directory(delta)));
    const expandable = canExpand();
    const labels = rule.match.resources.join(', ');
    const details = ['Requested access: ' + labels, 'Workspace: ' + request.cwd,
      request.directoryGrants?.length && 'Directory access includes descendants: ' + JSON.stringify(request.directoryGrants),
      expandable && request.directoryGrants.length && 'Expand sandbox grants ordinary tools access to those directories and their descendants in the selected scope.',
      request.profile === 'escalated' && 'Host access: this child runs outside both file and network isolation as your OS user.',
      request.runCwd && 'Working directory: ' + request.runCwd,
      request.origin && 'Originating Bash command (not user authorization): ' + JSON.stringify(request.origin.command),
      'Reason: ' + request.justification, request.executable && 'Executable: ' + request.executable.path,
      request.shell && 'Shell: ' + request.shell,
      expandable && 'Expand sandbox enables ordinary tools to access ALL listed resources in the selected scope. Saved writes are read-only in file read mode.',
      rule.match.fields?.length && 'Command fields in order: ' + rule.match.fields.join(', '),
      'Tool arguments:', ...Object.entries(request.args).map(([key, value]) =>
        key + ': ' + (typeof value === 'string' ? value : JSON.stringify(value, null, 2))),
    ].filter(Boolean).join('\n');
    const choice = await pickApproval(ctx, 'Approval · ' + request.tool, details, rule, expandable, signal);
    signal.throwIfAborted();
    if (!choice || choice.action === 'Deny') throw new Error('User denied the action');
    let added;
    if (choice.action === 'Remember command') this.remember(choice.rule, choice.scope);
    else if (choice.action === 'Expand sandbox' && expandable) {
      if (!canExpand()) throw new Error('Requested resource changed; request the action again');
      added = this.stores()[choice.scope].saveAll(request.grants.map(delta => resourceRule(delta, directory(delta))));
    } else if (choice.action !== 'Allow once') throw new Error('Invalid approval');
    if (added?.length) this.onUpdate(grantChanges(added.map(rule => [null, { source: choice.scope, rule }])));
    return 'user · ' + choice.action + (choice.scope ? ' · ' + choice.scope : '');
  }
}
