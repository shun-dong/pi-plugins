import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { permission, reviewers } from './config.js';
import { grantPage, settingsPage, scopes } from './panel.js';
import { fileModeLabel } from './status.js';
import { networkModes } from './network.js';
import { same } from './gateway.js';
import { matchesResourceTarget, moveGrant, moveGrants, parseResource, permissionLabel } from './rules.js';
import { describeRule } from './matching.js';
import { commandGrant, resourceGrant } from './grant-editor.js';
import { grantChanges } from './updates.js';
import { literalText, literalValue, singleLine } from './notation.js';

async function updatePermissionSettings(runtime, cwd, edit) {
  const { FileSettingsStorage } = await import(pathToFileURL(join(runtime.piDir, 'dist/core/settings-manager.js')).href);
  const storage = new FileSettingsStorage(cwd, runtime.agentDir);
  storage.withLock('global', current => {
    const settings = JSON.parse(current || '{}');
    const config = settings['pi-sandbox-permissions'] ??= {};
    const policy = config.permission ??= {};
    edit(policy);
    return JSON.stringify(settings, null, 2) + '\n';
  });
}

async function updateConfiguredGrant(gate, runtime, cwd, delta, replacement) {
  let updated;
  await updatePermissionSettings(runtime, cwd, policy => {
    const allow = policy.allow?.map(permission) ?? [];
    if (!allow.some(item => same(item, delta))) throw new Error('Settings changed. Reopen permissions.');
    updated = allow.filter(item => !same(item, delta));
    if (replacement && !updated.some(item => same(item, replacement))) updated.push(replacement);
    policy.allow = updated;
  });
  gate.config.permission.allow = updated;
}

function entries(gate, sandbox) {
  const entries = sandbox ? [] : gate.config.permission.allow.map(delta => ({
    source: 'Config', label: 'Allow request · ' + permissionLabel(delta), delta,
  }));
  for (const [source, store] of Object.entries(gate.stores())) {
    for (const rule of store.list()) {
      if (Boolean(rule.resource) === sandbox) entries.push({ source, store, rule, label: rule.label });
    }
  }
  return entries;
}

const scopeLabel = (source, scope) => '[' + source + (scope && scope !== source ? ' → ' + scope : '') + ']';

function scopedRule(gate, rule, source, scope) {
  if (rule.resource) {
    if (gate.denies(rule.resource)) throw new Error('Permission denied by rule');
    if (!matchesResourceTarget(rule.resource, rule.directory)) throw new Error('Resource changed; reopen grants');
  }
  if (rule.match && (scope === 'Global' || source === 'Global')) {
    return describeRule({ ...rule.match, workspace: scope === 'Global' ? null : gate.cwd });
  }
  return rule;
}

async function grants(ctx, gate, runtime, gateway, sandbox, exitHint) {
  const title = sandbox ? 'Extension' : 'Grants', pending = new Map();
  let addScope = scopes[0], signal = gate.elevated.signal;
  const current = () => !signal.aborted && gateway() === gate;
  function revoke() {
    if (sandbox) gate.invalidate();
    else gate.revokeElevation();
    signal = gate.elevated.signal;
  }
  function getRows() {
    const rows = entries(gate, sandbox).map(grant => {
      const { source, rule, delta } = grant, id = source + ':' + (rule?.key ?? permissionLabel(delta));
      const scope = rule && (pending.get(id)?.scope ?? source);
      return { id, grant, scope, label: scopeLabel(source, scope), value: grant.label,
        command: Boolean(rule?.match), enter: delta ? 'Edit allowance' : sandbox ? 'Edit resource' : 'Edit resources' };
    });
    rows.push({ id: 'add', label: sandbox ? 'Add resource grant' : 'Add command grant', scope: addScope, value: '[' + addScope + ']',
      command: !sandbox, enter: sandbox ? 'Add resource' : 'Edit resources' });
    return rows;
  }
  function stageScope(row, scope) {
    if (!row.scope || !scopes.includes(scope)) return;
    row.scope = scope;
    if (row.grant) {
      if (scope === row.grant.source) pending.delete(row.id);
      else pending.set(row.id, { grant: row.grant, scope });
      row.label = scopeLabel(row.grant.source, scope);
    } else {
      addScope = scope; row.value = '[' + scope + ']';
    }
  }
  async function edit(row, action, inline) {
    const entry = row.grant, previous = entry?.rule;
    let saved;
    try {
      if (entry?.delta) {
        let replacement;
        if (action !== 'remove') {
          const host = entry.delta.kind === 'unsandboxed';
          const value = await ctx.ui.editor(host ? 'Edit allowed permission (JSON)' : 'Edit configured request · file:/path · @file:/path · net:host[:port]',
            host ? JSON.stringify(entry.delta) : literalText(permissionLabel(entry.delta)));
          if (value === undefined) return;
          replacement = host ? permission(JSON.parse(value)) : parseResource(literalValue(value));
          if (same(entry.delta, replacement)) return;
          saved = { source: entry.source, delta: replacement };
        }
        signal.throwIfAborted();
        await updateConfiguredGrant(gate, runtime, ctx.cwd, entry.delta, replacement);
      } else if (action === 'remove') entry.store.change(previous);
      else {
        const scope = row.scope, store = gate.stores()[scope];
        let next = sandbox ? await resourceGrant(ctx, gate, scope, previous) : await commandGrant(ctx, gate, runtime, scope, action, previous, inline);
        if (!next) return;
        signal.throwIfAborted();
        next = scopedRule(gate, next, entry?.source, scope);
        if (previous && entry.store !== store) moveGrant(entry.store, previous, store, next);
        else if (next.key !== previous?.key) store.change(previous, next);
        else return;
        saved = { source: scope, rule: next };
      }
      if (entry) {
        pending.delete(row.id);
        if (!signal.aborted) revoke();
      } else addScope = scopes[0];
      gate.onUpdate(grantChanges([[entry, saved]]));
    } catch (error) {
      // A failed combined edit must not later promote the unedited rule.
      pending.delete(row.id);
      ctx.ui.notify(singleLine(error.message), 'error');
    }
  }
  const exit = await grantPage(ctx, title, getRows, exitHint, stageScope, edit, current, () => signal);
  if (exit !== 'leave' || !pending.size || !current()) return;
  try {
    const stores = gate.stores();
    const changes = [...pending.values()].map(({ grant, scope }) => [grant,
      { store: stores[scope], source: scope, rule: scopedRule(gate, grant.rule, grant.source, scope) }]);
    moveGrants(changes.map(([a, b]) => ({ from: a.store, previous: a.rule, to: b.store, next: b.rule })));
    revoke();
    gate.onUpdate(grantChanges(changes));
  } catch (error) { ctx.ui.notify('Could not save scope changes: ' + singleLine(error.message), 'error'); }
}

function applyModes(gate, { profile = gate.profile, mode = gate.permissionMode, reviewer = gate.reviewer, elevation = gate.escalation }) {
  const oldFile = gate.profile, oldApproval = gate.approval, oldReviewer = gate.reviewer;
  const fileChanged = oldFile !== profile;
  const reviewChanged = gate.permissionMode !== mode || gate.reviewer !== reviewer || gate.escalation !== elevation;
  Object.assign(gate, { profile, permissionMode: mode, reviewer, escalation: elevation });
  if (fileChanged) gate.invalidate();
  else if (reviewChanged) gate.revokeElevation();
  const changed = [['file mode', oldFile, profile], ['approval', oldApproval, gate.approval], ['reviewer', oldReviewer, reviewer]]
    .filter(([, old, next]) => old !== next).map(([label, old, next]) => `${label}: ${old} → ${next}`);
  if (changed.length) gate.onUpdate(changed.join('; ') + '.');
}
const approvals = ['auto', 'manual', 'deny'];
const reviewerLabel = id => id[0].toUpperCase() + id.slice(1);
const reviewerLabels = reviewers.map(reviewerLabel);
const setApproval = (gate, mode, reviewer) => applyModes(gate, mode === 'deny' ? { elevation: false, reviewer } : { mode, elevation: true, reviewer });

export function registerMenus(pi, { gateway, runtime, status, network }) {
  function activeGate() {
    const gate = gateway();
    if (!gate) throw new Error('Security settings unavailable');
    return gate;
  }
  async function selectReviewer(gate, ctx, reviewer, approval = gate.approval, current = () => gateway() === gate) {
    try {
      await updatePermissionSettings(runtime, ctx.cwd, policy => {
        if (!current()) throw new Error('Permissions changed; reopen permissions');
        policy.reviewer = reviewer;
      });
    } catch (error) {
      ctx.ui.notify('Could not save the default reviewer: ' + error.message, 'error');
      return;
    }
    if (!current()) return;
    gate.config.permission.reviewer = reviewer;
    setApproval(gate, approval, reviewer);
  }
  pi.registerCommand('sandbox', { description: 'Set file and network access or manage sandbox extensions', async handler(arg, ctx) {
    const gate = activeGate();
    arg = arg.trim();
    if (['extension', 'grants'].includes(arg)) return grants(ctx, gate, runtime, gateway, true, 'Esc close');
    if (arg) {
      if (networkModes.includes(arg) || arg === 'allowlist') network(arg);
      else if (['read-only', 'workspace-write'].includes(arg)) applyModes(gate, { profile: arg });
      else if (['elevation-on', 'elevation-off'].includes(arg)) applyModes(gate, { elevation: arg === 'elevation-on' });
      else return ctx.ui.notify('Choose read-only, workspace-write, off, whitelist, blacklist or extension.', 'warning');
      return status();
    }
    return settingsPage(ctx, 'Sandbox', () => [
      { label: 'File', value: fileModeLabel(gate).slice(5), values: ['read', 'write'], hint: 'Base filesystem access.' },
      { label: 'Network', value: gate.networkMode, values: networkModes, hint: 'Outbound proxy policy.' },
      { label: 'Extension', value: entries(gate, true).length, hint: 'Resources available to ordinary tools.' },
    ], (id, value) => {
      if (id === 'Extension') return grants(ctx, gate, runtime, gateway, true, 'Esc back');
      if (id === 'File') applyModes(gate, { profile: value === 'write' ? 'workspace-write' : 'read-only' });
      else network(value);
      status();
    }, () => gateway() === gate);
  } });

  pi.registerCommand('permissions', { description: 'Choose approval mode and reviewer, or manage grants', async handler(arg, ctx) {
    const gate = activeGate();
    const audit = () => ctx.ui.notify(gate.audit.join('\n') || 'No permission decisions yet.');
    arg = arg.trim();
    if (arg === 'audit') return audit();
    if (approvals.includes(arg)) { setApproval(gate, arg); return status(); }
    const reviewer = reviewers.find(id => arg === 'reviewer ' + id);
    if (reviewer) return selectReviewer(gate, ctx, reviewer);
    if (['grants', 'rules'].includes(arg)) return grants(ctx, gate, runtime, gateway, false, 'Esc close');
    if (arg) return ctx.ui.notify('Choose auto, manual, deny, reviewer codex|jev|self, grants or audit.', 'warning');
    // Cycling a menu is not a policy change. Keep the effective gateway,
    // requests in flight, reviewer on disk and status line unchanged until Back.
    const initial = { approval: gate.approval, reviewer: gate.reviewer };
    const draft = { ...initial };
    const current = () => gateway() === gate && gate.approval === initial.approval && gate.reviewer === initial.reviewer;
    const exit = await settingsPage(ctx, 'Permissions', () => {
      const rows = [{ label: 'Approval', value: draft.approval, values: approvals, hint: 'Esc applies approval and reviewer changes.' }];
      if (draft.approval === 'auto') rows.push({ label: 'Reviewer', value: reviewerLabel(draft.reviewer), values: reviewerLabels,
        hint: 'Esc saves the default. Self uses the current Pi model.' });
      rows.push({ label: 'Grants', value: entries(gate, false).length, hint: 'Rules for explicit requests only.' },
        { label: 'Audit', value: gate.audit.length, hint: 'Recent permission decisions.' });
      return rows;
    }, (id, value) => {
      switch (id) {
        case 'Approval': draft.approval = value; break;
        case 'Reviewer': draft.reviewer = value.toLowerCase(); break;
        case 'Grants': return grants(ctx, gate, runtime, gateway, false, 'Esc back');
        case 'Audit': audit(); return 'close';
      }
    }, current);
    if (exit !== 'leave' || !current() || same(draft, initial)) return;
    if (draft.reviewer !== initial.reviewer) await selectReviewer(gate, ctx, draft.reviewer, draft.approval, current);
    else setApproval(gate, draft.approval);
    status();
  } });

  pi.registerShortcut('alt+s', {
    description: 'Toggle read/manual and write/auto without reenabling denied requests',
    handler(ctx) {
      const gate = activeGate();
      const writing = gate.profile === 'read-only' && (gate.approval === 'deny' || gate.approval === 'manual');
      applyModes(gate, { profile: writing ? 'workspace-write' : 'read-only', mode: writing ? 'auto' : 'manual' });
      status();
    },
  });
}
