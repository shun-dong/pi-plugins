import { realpathSync } from 'node:fs';
import { permission } from './config.js';
import { networkMode, proxyPolicy } from './network.js';
import { openProxy } from './proxy.js';
import { directoryGrantPaths, matchesResourceTarget, permissionLabel } from './rules.js';
import { digest } from './matching.js';
import { runSandbox } from './sandbox.js';
import { prepareExec, serveBroker } from './broker.js';

// Menu-authored commands bind the same policy as an actual explicit request.
export function executionPolicy(gate, host) {
  const defaults = gate.config.sandbox;
  const sandbox = { ...defaults, network: { ...defaults.network, mode: gate.networkMode } };
  const resources = host ? [] : gate.resources().filter(g => matchesResourceTarget(g, g.directory));
  return { sandbox, baseProfile: gate.profile, profile: host ? 'escalated' : gate.profile, deny: gate.config.permission.deny, resources,
    ambientKey: digest([...new Set(resources.map(g => (g.directory ? 'directory:' : '') + permissionLabel(g)))].sort()) };
}

export class ExecutionController {
  constructor(gateway, runtime) {
    this.gateway = gateway;
    this.runtime = runtime;
    this.leases = new Set();
    this.networkScope = new AbortController();
  }
  setNetwork(mode) {
    mode = networkMode(mode);
    const previous = this.gateway.networkMode;
    if (previous === mode) return;
    this.gateway.networkMode = mode;
    // Pending proposals bind the entire policy. Only explicit endpoint executions
    // also need to be cancelled; ordinary calls keep the existing lease behavior.
    this.networkScope.abort(new Error('Network mode changed; request the action again'));
    this.networkScope = new AbortController();
    if (mode === 'off' || previous === 'blacklist') {
      for (const lease of this.leases) lease.disconnect();
    }
    this.gateway.onUpdate(`network: ${previous} → ${mode}.`);
  }
  async execute(ctx, action, request, argv, options = {}) {
    const gate = this.gateway;
    const lifetime = new AbortController();
    const { sandbox_permissions: mode = 'use_default', additional_permissions: extra = [], justification } = request;
    if (!['use_default', 'require_escalated'].includes(mode) || !Array.isArray(extra)) throw new Error('Invalid permission request');
    if (extra.length && mode === 'require_escalated') throw new Error('Use either scoped or unsandboxed permissions');
    const unique = new Map(extra.map(permission).map(p => [permissionLabel(p), p]));
    const grants = [...unique.keys()].sort().map(k => unique.get(k));
    if (grants.some(p => p.kind === 'unsandboxed')) throw new Error('Use require_escalated for unsandboxed execution');
    if (mode === 'require_escalated') grants.push({ kind: 'unsandboxed' });
    if (grants.length && action.tool === 'bash') throw new Error('Bash cannot elevate its own sandbox; use permit');
    if (grants.length && !gate.escalation) throw new Error('Elevation requests are disabled (approval deny)');
    if (grants.length && !justification?.trim()) throw new Error('A justification is required');
    const netGrants = grants.filter(p => p.kind === 'net.connect');
    const elevationEpoch = gate.elevated.signal;
    const signal = AbortSignal.any([gate.controller.signal, grants.length ? gate.elevated.signal : undefined,
      netGrants.length || action.tool === 'grant' ? this.networkScope.signal : undefined, options.signal, lifetime.signal].filter(Boolean));
    const { resources, ...policy } = executionPolicy(gate, mode === 'require_escalated');
    const { sandbox } = policy;
    const plan = { ...action, ...policy, cwd: realpathSync(action.cwd), grants, directoryGrants: directoryGrantPaths(grants) };
    let lease;
    try {
      if (plan.tool === 'grant') {
        if (!grants.length || argv || options.input !== undefined) throw new Error('Invalid grant proposal');
        const scope = await gate.authorize(ctx, plan, grants, justification, signal, this.runtime);
        options.stdout?.(Buffer.from(`Command grant approved [${scope}]. No command ran.\n`));
        return 0;
      }
      if (grants.length) await gate.authorize(ctx, plan, grants, justification, signal);
      if (plan.profile !== 'escalated') {
        const trusted = [...sandbox.network.allow, ...resources.filter(d => d.kind === 'net.connect'), ...netGrants];
        lease = await openProxy(proxyPolicy(gate, trusted), signal);
        this.leases.add(lease);
      }
      const broker = plan.tool === 'bash' && !grants.length && gate.escalation ? (stream, outerSignal) => serveBroker(stream,
        (msg, io) => {
          if (!gate.escalation) throw new Error('Elevation requests are disabled (approval deny)');
          const job = prepareExec(plan, msg, this.runtime);
          return this.execute(ctx, job.action, job.request, job.argv, { ...io, input: job.input });
        }, AbortSignal.any([outerSignal, elevationEpoch])) : undefined;
      signal.throwIfAborted();
      return await runSandbox({ ...plan, resources }, this.runtime, argv, { ...options, broker, socket: lease?.socket, signal });
    } finally {
      this.leases.delete(lease);
      lifetime.abort();
      await lease?.close();
    }
  }
}
